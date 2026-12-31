const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'state.json');

const ROUND_DURATION = 60;
const LOCK_AT_SECONDS = 5;
const RESULT_COOLDOWN = 5;

const ADMIN_USERNAME = 'manh2010';
const ADMIN_PASSWORD = '2010';
const ADMIN_START_BALANCE = 100000000;
const NEW_USER_BONUS = 2000;
const TICKET_MAX_AMOUNT = 2000;
const WITHDRAW_MIN_AMOUNT = 20000;
const WITHDRAW_MAX_AMOUNT = 20000;

function nowTimeStr(ts = Date.now()) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatMoney(n) {
    return Math.floor(Number(n) || 0).toLocaleString('en-US');
}

function generateDiceForOutcome(outcome) {
    for (let i = 0; i < 200; i++) {
        const d = [
            1 + Math.floor(Math.random() * 6),
            1 + Math.floor(Math.random() * 6),
            1 + Math.floor(Math.random() * 6)
        ];
        const sum = d[0] + d[1] + d[2];
        if ((outcome === 'tai' && sum >= 11) || (outcome === 'xiu' && sum <= 10)) {
            return d;
        }
    }
    return outcome === 'tai' ? [4, 5, 6] : [1, 2, 3];
}

function createInitialDb() {
    return {
        users: {
            [ADMIN_USERNAME]: {
                password: ADMIN_PASSWORD,
                balance: ADMIN_START_BALANCE,
                role: 'admin',
                createdAt: Date.now()
            }
        },
        sessionId: 1,
        history: [],
        chat: [],
        tickets: [],
        withdraws: [],
        giftcodes: [],
        linkTasks: [],
        linkSubmissions: [],
        betHistoryByUser: {},
        checkinByUser: {},
        aiServerEnabled: true,
        aiStats: { wins: 0, losses: 0, lastEvaluatedSessionId: null }
    };
}

function loadDb() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        if (!fs.existsSync(DB_FILE)) {
            const init = createInitialDb();
            fs.writeFileSync(DB_FILE, JSON.stringify(init, null, 2), 'utf8');
            return init;
        }
        const raw = fs.readFileSync(DB_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        const init = createInitialDb();
        const db = Object.assign(init, parsed || {});
        if (!db.users || !db.users[ADMIN_USERNAME]) {
            db.users = Object.assign({}, init.users, db.users || {});
        }
        db.sessionId = Math.max(1, parseInt(db.sessionId, 10) || 1);
        db.history = Array.isArray(db.history) ? db.history : [];
        db.chat = Array.isArray(db.chat) ? db.chat : [];
        db.tickets = Array.isArray(db.tickets) ? db.tickets : [];
        db.withdraws = Array.isArray(db.withdraws) ? db.withdraws : [];
        db.giftcodes = Array.isArray(db.giftcodes) ? db.giftcodes : [];
        db.linkTasks = Array.isArray(db.linkTasks) ? db.linkTasks : [];
        db.linkSubmissions = Array.isArray(db.linkSubmissions) ? db.linkSubmissions : [];
        db.betHistoryByUser = db.betHistoryByUser && typeof db.betHistoryByUser === 'object' ? db.betHistoryByUser : {};
        db.checkinByUser = db.checkinByUser && typeof db.checkinByUser === 'object' ? db.checkinByUser : {};
        db.aiStats = Object.assign({ wins: 0, losses: 0, lastEvaluatedSessionId: null }, db.aiStats || {});
        return db;
    } catch (err) {
        console.error('Load DB error:', err);
        return createInitialDb();
    }
}

let saveTimer = null;
function saveDbImmediate() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
    } catch (err) {
        console.error('Save DB error:', err);
    }
}
function scheduleSaveDb() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        saveDbImmediate();
    }, 250);
}

const db = loadDb();
const sessions = new Map();

const roundState = {
    phase: 'betting',
    timeLeft: ROUND_DURATION,
    dice: [1, 2, 3],
    lastResult: null,
    plannedOutcome: null,
    plannedDice: null,
    simPlayers: { tai: 12, xiu: 15 },
    simPools: { tai: 1250000, xiu: 1480000 },
    userBets: { tai: {}, xiu: {} },
    aiPrediction: null
};

function computeAiPredictionForSession(sessId) {
    const outcome = Math.random() < 0.5 ? 'tai' : 'xiu';
    const lowOutcome = outcome === 'tai' ? 'xiu' : 'tai';
    const highPercent = 58 + Math.floor(Math.random() * 27);
    const lowPercent = 100 - highPercent;
    const highName = outcome === 'tai' ? 'TÀI' : 'XỈU';
    return {
        sessionId: sessId,
        outcome,
        lowOutcome,
        highPercent,
        lowPercent,
        reason: `Phiên #${sessId}: ${highName} tỉ lệ cao hơn (${highPercent}% / ${lowPercent}%)`
    };
}

function planRound() {
    roundState.plannedOutcome = Math.random() < 0.5 ? 'tai' : 'xiu';
    roundState.plannedDice = generateDiceForOutcome(roundState.plannedOutcome);
    roundState.aiPrediction = computeAiPredictionForSession(db.sessionId);
}

function pushSystemChat(text) {
    db.chat.push({
        username: 'Hệ thống',
        role: 'system',
        text,
        time: nowTimeStr(),
        ts: Date.now()
    });
    if (db.chat.length > 100) db.chat.splice(0, db.chat.length - 100);
    scheduleSaveDb();
}

function sumUserBets(mapObj) {
    return Object.values(mapObj || {}).reduce((acc, v) => acc + (Number(v) || 0), 0);
}

function getPublicRoundSnapshot() {
    const realTai = sumUserBets(roundState.userBets.tai);
    const realXiu = sumUserBets(roundState.userBets.xiu);
    const realPlayersTai = Object.keys(roundState.userBets.tai).length;
    const realPlayersXiu = Object.keys(roundState.userBets.xiu).length;

    return {
        sessionId: db.sessionId,
        phase: roundState.phase,
        timeLeft: roundState.timeLeft,
        dice: roundState.dice,
        lastResult: roundState.lastResult,
        players: {
            tai: roundState.simPlayers.tai + realPlayersTai,
            xiu: roundState.simPlayers.xiu + realPlayersXiu
        },
        pools: {
            tai: roundState.simPools.tai + realTai,
            xiu: roundState.simPools.xiu + realXiu
        },
        aiServerEnabled: !!db.aiServerEnabled,
        aiPrediction: roundState.aiPrediction,
        aiStats: db.aiStats
    };
}

function getAdminSnapshot() {
    const usersSanitized = {};
    for (const [name, u] of Object.entries(db.users)) {
        usersSanitized[name] = {
            password: u.password,
            balance: Number(u.balance) || 0,
            role: u.role || (name === ADMIN_USERNAME ? 'admin' : 'user'),
            createdAt: u.createdAt || 0
        };
    }
    return {
        users: usersSanitized,
        tickets: db.tickets,
        withdraws: db.withdraws,
        giftcodes: db.giftcodes,
        linkTasks: db.linkTasks,
        linkSubmissions: db.linkSubmissions,
        plannedOutcome: roundState.plannedOutcome,
        plannedDice: roundState.plannedDice
    };
}

const app = express();
app.use(express.json());

app.get('/healthz', (req, res) => res.status(200).send('OK'));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function sendJson(ws, payload) {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(payload));
    }
}

function broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const client of wss.clients) {
        if (client.readyState === 1) {
            client.send(raw);
        }
    }
}

function getAuthedUser(ws) {
    if (!ws || !ws.token) return null;
    const username = sessions.get(ws.token);
    if (!username || !db.users[username]) return null;
    return username;
}

function isAdmin(username) {
    if (!username || !db.users[username]) return false;
    return username === ADMIN_USERNAME || db.users[username].role === 'admin';
}

function pushUserState(ws) {
    const username = getAuthedUser(ws);
    if (!username) {
        sendJson(ws, { type: 'auth_state', user: null, admin: null });
        return;
    }
    const u = db.users[username];
    const adminFlag = isAdmin(username);
    sendJson(ws, {
        type: 'auth_state',
        user: {
            username,
            role: u.role || (adminFlag ? 'admin' : 'user'),
            balance: Number(u.balance) || 0,
            bets: {
                tai: Number(roundState.userBets.tai[username]) || 0,
                xiu: Number(roundState.userBets.xiu[username]) || 0
            },
            betHistory: db.betHistoryByUser[username] || [],
            checkin: db.checkinByUser[username] || { nextDay: 1, lastDate: '', lastCheckinDate: '', streak: 0, cycleCount: 0, history: [] }
        },
        admin: adminFlag ? getAdminSnapshot() : null
    });
}

function broadcastAdminStates() {
    const snap = getAdminSnapshot();
    for (const client of wss.clients) {
        if (client.readyState === 1) {
            const uname = getAuthedUser(client);
            if (isAdmin(uname)) {
                sendJson(client, { type: 'admin_state', admin: snap });
            }
        }
    }
}

function broadcastPublicState() {
    broadcast({
        type: 'public_state',
        round: getPublicRoundSnapshot(),
        history: db.history.slice(-50),
        chat: db.chat.slice(-100),
        linkTasks: db.linkTasks,
        onlineCount: wss.clients.size
    });
}

function broadcastUserBalances() {
    for (const client of wss.clients) {
        if (client.readyState === 1) {
            const uname = getAuthedUser(client);
            if (uname && db.users[uname]) {
                sendJson(client, {
                    type: 'balance_update',
                    balance: Number(db.users[uname].balance) || 0,
                    bets: {
                        tai: Number(roundState.userBets.tai[uname]) || 0,
                        xiu: Number(roundState.userBets.xiu[uname]) || 0
                    }
                });
            }
        }
    }
}

function startBettingRound() {
    roundState.phase = 'betting';
    roundState.timeLeft = ROUND_DURATION;
    roundState.userBets = { tai: {}, xiu: {} };
    roundState.simPlayers = {
        tai: 8 + Math.floor(Math.random() * 25),
        xiu: 8 + Math.floor(Math.random() * 25)
    };
    roundState.simPools = {
        tai: 500000 + Math.floor(Math.random() * 3500000),
        xiu: 500000 + Math.floor(Math.random() * 3500000)
    };
    planRound();
    broadcastPublicState();
    broadcastAdminStates();
    broadcastUserBalances();
}

function settleRound() {
    const dice = roundState.plannedDice ? [...roundState.plannedDice] : generateDiceForOutcome(Math.random() < 0.5 ? 'tai' : 'xiu');
    roundState.dice = dice;
    const sum = dice[0] + dice[1] + dice[2];
    const outcome = sum >= 11 ? 'tai' : 'xiu';
    const settledSessionId = db.sessionId;

    roundState.phase = 'result';
    roundState.lastResult = { sessionId: settledSessionId, dice, sum, outcome };

    db.history.push({
        sessionId: settledSessionId,
        dice,
        sum,
        outcome,
        ts: Date.now()
    });
    if (db.history.length > 50) db.history = db.history.slice(-50);

    if (roundState.aiPrediction && roundState.aiPrediction.sessionId === settledSessionId && db.aiStats.lastEvaluatedSessionId !== settledSessionId) {
        if (roundState.aiPrediction.outcome === outcome) db.aiStats.wins = (Number(db.aiStats.wins) || 0) + 1;
        else db.aiStats.losses = (Number(db.aiStats.losses) || 0) + 1;
        db.aiStats.lastEvaluatedSessionId = settledSessionId;
    }

    const allBettors = new Set([
        ...Object.keys(roundState.userBets.tai),
        ...Object.keys(roundState.userBets.xiu)
    ]);

    for (const uname of allBettors) {
        const u = db.users[uname];
        if (!u) continue;
        const bTai = Number(roundState.userBets.tai[uname]) || 0;
        const bXiu = Number(roundState.userBets.xiu[uname]) || 0;
        const side = bTai > 0 ? 'tai' : 'xiu';
        const betAmount = bTai > 0 ? bTai : bXiu;
        const isWin = side === outcome;
        const profit = isWin ? betAmount : -betAmount;

        if (isWin) {
            u.balance = (Number(u.balance) || 0) + betAmount * 2;
        }

        if (!Array.isArray(db.betHistoryByUser[uname])) db.betHistoryByUser[uname] = [];
        db.betHistoryByUser[uname].unshift({
            sessionId: settledSessionId,
            time: nowTimeStr(),
            side,
            betAmount,
            outcome,
            sum,
            profit
        });
        if (db.betHistoryByUser[uname].length > 100) db.betHistoryByUser[uname].length = 100;

        for (const client of wss.clients) {
            if (client.readyState === 1 && getAuthedUser(client) === uname) {
                sendJson(client, {
                    type: 'round_payout',
                    sessionId: settledSessionId,
                    side,
                    betAmount,
                    outcome,
                    sum,
                    isWin,
                    profit,
                    balance: Number(u.balance) || 0,
                    betHistory: db.betHistoryByUser[uname]
                });
            }
        }
    }

    db.sessionId = settledSessionId + 1;
    scheduleSaveDb();
    broadcastPublicState();
    broadcastAdminStates();

    setTimeout(() => {
        startBettingRound();
    }, RESULT_COOLDOWN * 1000);
}

planRound();
setInterval(() => {
    if (roundState.phase === 'betting' || roundState.phase === 'locked') {
        if (roundState.phase === 'betting') {
            roundState.simPlayers.tai += Math.floor(Math.random() * 3);
            roundState.simPlayers.xiu += Math.floor(Math.random() * 3);
            roundState.simPools.tai += (50000 + Math.floor(Math.random() * 450000));
            roundState.simPools.xiu += (50000 + Math.floor(Math.random() * 450000));
        }

        roundState.timeLeft = Math.max(0, roundState.timeLeft - 1);
        if (roundState.timeLeft <= LOCK_AT_SECONDS && roundState.timeLeft > 0) {
            roundState.phase = 'locked';
        }
        if (roundState.timeLeft === 0) {
            roundState.phase = 'shaking';
            broadcastPublicState();
            setTimeout(() => {
                settleRound();
            }, 1200);
            return;
        }
        broadcastPublicState();
    }
}, 1000);

wss.on('connection', (ws) => {
    sendJson(ws, {
        type: 'public_state',
        round: getPublicRoundSnapshot(),
        history: db.history.slice(-50),
        chat: db.chat.slice(-100),
        linkTasks: db.linkTasks,
        onlineCount: wss.clients.size
    });
    broadcast({ type: 'online_count', onlineCount: wss.clients.size });

    ws.on('message', (raw) => {
        let msg = null;
        try {
            msg = JSON.parse(String(raw));
        } catch (e) {
            return;
        }
        if (!msg || typeof msg.type !== 'string') return;

        const err = (text) => sendJson(ws, { type: 'toast', message: text, kind: 'lose' });
        const ok = (text, kind = 'win') => sendJson(ws, { type: 'toast', message: text, kind });

        if (msg.type === 'resume_session') {
            const token = String(msg.token || '');
            if (token && sessions.has(token)) {
                ws.token = token;
            }
            pushUserState(ws);
            return;
        }

        if (msg.type === 'login') {
            const username = String(msg.username || '').trim();
            const password = String(msg.password || '').trim();
            if (!username || !password) return err('Vui lòng nhập đầy đủ tên và mật khẩu!');
            const u = db.users[username];
            if (!u || u.password !== password) return err('Sai tên đăng nhập hoặc mật khẩu!');
            const token = crypto.randomBytes(24).toString('hex');
            sessions.set(token, username);
            ws.token = token;
            sendJson(ws, { type: 'auth_token', token });
            ok(`Chào mừng ${username}!`, 'win');
            pushUserState(ws);
            return;
        }

        if (msg.type === 'register') {
            const username = String(msg.username || '').trim();
            const password = String(msg.password || '').trim();
            if (username.length < 3 || username.length > 16) return err('Tên đăng nhập phải từ 3 đến 16 ký tự!');
            if (password.length < 4) return err('Mật khẩu tối thiểu 4 ký tự!');
            if (db.users[username]) return err('Tên đăng nhập này đã tồn tại!');
            db.users[username] = {
                password,
                balance: NEW_USER_BONUS,
                role: 'user',
                createdAt: Date.now()
            };
            pushSystemChat(`🎉 Chào mừng thành viên mới ${username} (+${formatMoney(NEW_USER_BONUS)} xu)!`);
            scheduleSaveDb();
            const token = crypto.randomBytes(24).toString('hex');
            sessions.set(token, username);
            ws.token = token;
            sendJson(ws, { type: 'auth_token', token });
            ok(`Đăng ký thành công! Tặng +${formatMoney(NEW_USER_BONUS)} xu!`, 'win');
            pushUserState(ws);
            broadcastPublicState();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'logout') {
            if (ws.token) sessions.delete(ws.token);
            ws.token = null;
            pushUserState(ws);
            return;
        }

        if (msg.type === 'change_password') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const oldPw = String(msg.oldPassword || '');
            const newPw = String(msg.newPassword || '');
            const u = db.users[username];
            if (!u || u.password !== oldPw) return err('Mật khẩu hiện tại không đúng!');
            if (newPw.length < 4) return err('Mật khẩu mới tối thiểu 4 ký tự!');
            u.password = newPw;
            scheduleSaveDb();
            ok('Đổi mật khẩu thành công!', 'win');
            pushUserState(ws);
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'place_bet') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập để đặt cược!');
            if (roundState.phase !== 'betting') return err('Đã khóa cược phiên này!');
            const side = msg.side === 'tai' ? 'tai' : (msg.side === 'xiu' ? 'xiu' : null);
            const amount = parseInt(msg.amount, 10) || 0;
            if (!side || amount <= 0) return err('Số xu cược không hợp lệ!');
            const other = side === 'tai' ? 'xiu' : 'tai';
            if ((roundState.userBets[other][username] || 0) > 0) {
                return err(`Mỗi phiên chỉ được cược 1 cửa (bạn đã cược ${other.toUpperCase()})!`);
            }
            const u = db.users[username];
            if ((Number(u.balance) || 0) < amount) return err('Số dư không đủ để đặt cược!');
            u.balance = Number(u.balance) - amount;
            roundState.userBets[side][username] = (Number(roundState.userBets[side][username]) || 0) + amount;
            scheduleSaveDb();
            ok(`Đã cược ${formatMoney(amount)} xu vào ${side.toUpperCase()}!`, 'win');
            pushUserState(ws);
            broadcastPublicState();
            return;
        }

        if (msg.type === 'chat') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập để chat!');
            const text = String(msg.text || '').trim().slice(0, 160);
            if (!text) return;
            db.chat.push({
                username,
                role: isAdmin(username) ? 'admin' : 'user',
                text,
                time: nowTimeStr(),
                ts: Date.now()
            });
            if (db.chat.length > 100) db.chat.splice(0, db.chat.length - 100);
            scheduleSaveDb();
            broadcastPublicState();
            return;
        }

        if (msg.type === 'create_ticket') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const amount = parseInt(msg.amount, 10) || 0;
            if (amount <= 0 || amount > TICKET_MAX_AMOUNT) return err(`Tối đa nạp ${formatMoney(TICKET_MAX_AMOUNT)} xu / ticket!`);
            db.tickets.unshift({
                id: 'TK' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 90),
                username,
                amount,
                status: 'pending',
                time: nowTimeStr(),
                ts: Date.now()
            });
            pushSystemChat(`🎫 ${username} vừa tạo Ticket nạp ${formatMoney(amount)} xu (Chờ Admin duyệt)!`);
            scheduleSaveDb();
            ok(`Đã gửi Ticket nạp ${formatMoney(amount)} xu!`, 'win');
            broadcastPublicState();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'create_withdraw') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const bankName = String(msg.bankName || '').trim();
            const accountNumber = String(msg.accountNumber || '').trim();
            const amount = parseInt(msg.amount, 10) || 0;
            if (!bankName) return err('Vui lòng nhập 1. Tên ngân hàng!');
            if (!/^\d{9,}$/.test(accountNumber)) return err('Số TK phải có tối thiểu 9 chữ số!');
            if (amount < WITHDRAW_MIN_AMOUNT || amount > WITHDRAW_MAX_AMOUNT) return err('Số tiền rút tối thiểu 20K, tối đa 20K!');
            const u = db.users[username];
            if ((Number(u.balance) || 0) < amount) return err('Số dư không đủ để rút!');
            u.balance = Number(u.balance) - amount;
            db.withdraws.unshift({
                id: 'RT' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 90),
                username,
                bankName,
                accountNumber,
                amount,
                status: 'pending',
                time: nowTimeStr(),
                ts: Date.now()
            });
            pushSystemChat(`💸 ${username} vừa gửi yêu cầu rút ${formatMoney(amount)} xu (Chờ Admin duyệt)!`);
            scheduleSaveDb();
            ok(`Đã gửi yêu cầu rút ${formatMoney(amount)} xu!`, 'win');
            pushUserState(ws);
            broadcastPublicState();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'redeem_giftcode') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const code = String(msg.code || '').trim().toUpperCase();
            if (!code) return err('Vui lòng nhập mã code!');
            const found = db.giftcodes.find(g => String(g.code || '').toUpperCase() === code);
            if (!found) return err('Mã code không tồn tại hoặc đã bị xoá!');
            found.redeemedBy = Array.isArray(found.redeemedBy) ? found.redeemedBy : [];
            if (found.redeemedBy.includes(username)) return err('Mã này bạn đã nhận 1 lần!');
            const reward = Math.max(0, Number(found.amount) || 0);
            db.users[username].balance = (Number(db.users[username].balance) || 0) + reward;
            found.redeemedBy.push(username);
            found.uses = (Number(found.uses) || 0) + 1;
            scheduleSaveDb();
            ok(`Chúc mừng! Nhận +${formatMoney(reward)} xu từ mã ${found.code}!`, 'win');
            pushUserState(ws);
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'start_link_task') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const task = db.linkTasks.find(t => t.id === msg.taskId);
            if (!task) return err('Nhiệm vụ không còn tồn tại!');
            const exists = db.linkSubmissions.find(s => s.taskId === task.id && s.username === username && s.status === 'pending');
            if (!exists) {
                db.linkSubmissions.unshift({
                    id: 'SUB' + Date.now().toString().slice(-6) + Math.floor(Math.random() * 90),
                    taskId: task.id,
                    username,
                    url: task.url,
                    reward: task.reward,
                    status: 'pending',
                    time: nowTimeStr(),
                    ts: Date.now()
                });
                scheduleSaveDb();
            }
            ok('Đã nhận nhiệm vụ! Chờ Admin duyệt để nhận xu.', 'win');
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'daily_checkin') {
            const username = getAuthedUser(ws);
            if (!username) return err('Vui lòng đăng nhập!');
            const dNow = new Date();
            const today = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`;
            const dY = new Date(Date.now() - 86400000);
            const yesterday = `${dY.getFullYear()}-${String(dY.getMonth() + 1).padStart(2, '0')}-${String(dY.getDate()).padStart(2, '0')}`;
            const st = Object.assign({ nextDay: 1, lastDate: '', lastCheckinDate: '', streak: 0, cycleCount: 0, history: [] }, db.checkinByUser[username] || {});
            if ((st.lastCheckinDate || st.lastDate) === today) return err('Hôm nay bạn đã điểm danh rồi!');
            const dayClaimed = st.nextDay;
            const dayReward = dayClaimed <= 15 ? 500 : dayClaimed <= 23 ? 1000 : dayClaimed <= 28 ? 2000 : dayClaimed === 29 ? 3500 : 5000;
            const newStreak = st.lastCheckinDate === yesterday ? (Number(st.streak) || 0) + 1 : 1;
            const streakBonus = newStreak >= 2 ? newStreak * 50 : 0;
            const totalReward = dayReward + streakBonus;

            db.users[username].balance = (Number(db.users[username].balance) || 0) + totalReward;
            st.lastDate = today;
            st.lastCheckinDate = today;
            st.streak = newStreak;
            st.history.push({ day: dayClaimed, dayReward, streak: newStreak, streakBonus, reward: totalReward, date: today, ts: Date.now() });
            if (dayClaimed >= 30) {
                st.nextDay = 1;
                st.streak = 0;
                st.cycleCount = (Number(st.cycleCount) || 0) + 1;
            } else {
                st.nextDay = dayClaimed + 1;
            }
            db.checkinByUser[username] = st;
            scheduleSaveDb();
            ok(`Điểm danh Ngày ${dayClaimed}: +${formatMoney(totalReward)} xu!`, 'win');
            pushUserState(ws);
            return;
        }

        const adminName = getAuthedUser(ws);
        if (!isAdmin(adminName)) return;

        if (msg.type === 'admin_force_outcome') {
            if (roundState.phase !== 'betting') return err('Chỉ ép kết quả được trong lúc đang cược!');
            const outcome = msg.outcome === 'xiu' ? 'xiu' : 'tai';
            roundState.plannedOutcome = outcome;
            roundState.plannedDice = generateDiceForOutcome(outcome);
            ok(`Đã ép phiên #${db.sessionId} ra ${outcome.toUpperCase()}!`, 'info');
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_toggle_ai_server') {
            db.aiServerEnabled = !db.aiServerEnabled;
            pushSystemChat(db.aiServerEnabled
                ? `🤖 Admin ${ADMIN_USERNAME} đã BẬT AI Đoán toàn server!`
                : `🚫 Admin ${ADMIN_USERNAME} đã TẮT AI Đoán toàn server!`);
            scheduleSaveDb();
            broadcastPublicState();
            return;
        }

        if (msg.type === 'admin_topup') {
            const target = String(msg.target || '');
            const amount = parseInt(msg.amount, 10) || 0;
            if (!db.users[target] || amount <= 0) return err('Thông tin nạp không hợp lệ!');
            db.users[target].balance = (Number(db.users[target].balance) || 0) + amount;
            if (msg.announce) pushSystemChat(`💎 Admin ${ADMIN_USERNAME} đã nạp +${formatMoney(amount)} xu cho ${target}!`);
            scheduleSaveDb();
            ok(`Đã nạp +${formatMoney(amount)} xu cho ${target}!`, 'win');
            broadcastUserBalances();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_deduct') {
            const target = String(msg.target || '');
            const amount = parseInt(msg.amount, 10) || 0;
            if (!db.users[target] || amount <= 0) return err('Số xu trừ không hợp lệ!');
            const cur = Number(db.users[target].balance) || 0;
            if (amount > cur) return err('Số xu trừ lớn hơn số dư hiện tại!');
            db.users[target].balance = cur - amount;
            if (msg.announce) pushSystemChat(`⚠️ Admin ${ADMIN_USERNAME} đã trừ -${formatMoney(amount)} xu của ${target}!`);
            scheduleSaveDb();
            ok(`Đã trừ -${formatMoney(amount)} xu từ ${target}!`, 'info');
            broadcastUserBalances();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_ticket_action') {
            const t = db.tickets.find(x => x.id === msg.id);
            if (!t || t.status !== 'pending') return;
            if (msg.action === 'approve') {
                t.status = 'approved';
                if (db.users[t.username]) db.users[t.username].balance = (Number(db.users[t.username].balance) || 0) + t.amount;
                pushSystemChat(`✅ Admin đã duyệt Ticket nạp +${formatMoney(t.amount)} xu cho ${t.username}!`);
                ok(`Đã duyệt nạp +${formatMoney(t.amount)} xu cho ${t.username}!`, 'win');
            } else {
                t.status = 'rejected';
                ok(`Đã huỷ Ticket của ${t.username}`, 'info');
            }
            scheduleSaveDb();
            broadcastPublicState();
            broadcastUserBalances();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_withdraw_action') {
            const w = db.withdraws.find(x => x.id === msg.id);
            if (!w || w.status !== 'pending') return;
            if (msg.action === 'approve') {
                w.status = 'approved';
                pushSystemChat(`✅ Admin đã duyệt rút ${formatMoney(w.amount)} xu cho ${w.username}!`);
                ok(`Đã duyệt rút ${formatMoney(w.amount)} xu cho ${w.username}!`, 'win');
            } else {
                w.status = 'rejected';
                if (db.users[w.username]) db.users[w.username].balance = (Number(db.users[w.username].balance) || 0) + w.amount;
                ok(`Đã huỷ rút & hoàn ${formatMoney(w.amount)} xu cho ${w.username}!`, 'info');
            }
            scheduleSaveDb();
            broadcastPublicState();
            broadcastUserBalances();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_create_giftcode') {
            const code = String(msg.code || '').trim().toUpperCase();
            const amount = parseInt(msg.amount, 10) || 0;
            if (!code || amount <= 0) return err('Mã hoặc số xu không hợp lệ!');
            if (db.giftcodes.some(g => String(g.code).toUpperCase() === code)) return err(`Mã "${code}" đã tồn tại!`);
            db.giftcodes.unshift({
                id: 'GC' + Date.now().toString().slice(-6),
                code,
                amount,
                uses: 0,
                redeemedBy: [],
                time: nowTimeStr(),
                ts: Date.now()
            });
            scheduleSaveDb();
            ok(`Đã tạo mã ${code} (+${formatMoney(amount)} xu)!`, 'win');
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_delete_giftcode') {
            db.giftcodes = db.giftcodes.filter(g => g.id !== msg.id);
            scheduleSaveDb();
            ok('Đã xoá mã code!', 'info');
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_create_link') {
            const url = String(msg.url || '').trim();
            const reward = parseInt(msg.reward, 10) || 0;
            if (!url || reward <= 0) return err('Link hoặc số xu không hợp lệ!');
            db.linkTasks.unshift({
                id: 'LK' + Date.now().toString().slice(-6),
                url,
                reward,
                time: nowTimeStr(),
                ts: Date.now()
            });
            scheduleSaveDb();
            ok(`Đã tạo link nhiệm vụ (+${formatMoney(reward)} xu)!`, 'win');
            broadcastPublicState();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_delete_link') {
            db.linkTasks = db.linkTasks.filter(t => t.id !== msg.id);
            scheduleSaveDb();
            ok('Đã xoá link nhiệm vụ!', 'info');
            broadcastPublicState();
            broadcastAdminStates();
            return;
        }

        if (msg.type === 'admin_link_action') {
            const sub = db.linkSubmissions.find(s => s.id === msg.id);
            if (!sub || sub.status !== 'pending') return;
            if (msg.action === 'approve') {
                sub.status = 'approved';
                if (db.users[sub.username]) db.users[sub.username].balance = (Number(db.users[sub.username].balance) || 0) + (Number(sub.reward) || 0);
                pushSystemChat(`🔗 Admin đã duyệt nhiệm vụ Vượt link +${formatMoney(sub.reward)} xu cho ${sub.username}!`);
                ok(`Đã duyệt +${formatMoney(sub.reward)} xu cho ${sub.username}!`, 'win');
            } else {
                sub.status = 'rejected';
                ok(`Đã huỷ nhiệm vụ của ${sub.username}`, 'info');
            }
            scheduleSaveDb();
            broadcastPublicState();
            broadcastUserBalances();
            broadcastAdminStates();
        }
    });

    ws.on('close', () => {
        broadcast({ type: 'online_count', onlineCount: wss.clients.size });
    });
});

server.listen(PORT, () => {
    console.log(`Tai Xiu Online server listening on http://0.0.0.0:${PORT}`);
});
