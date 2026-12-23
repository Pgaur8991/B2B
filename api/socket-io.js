const http = require("node:http");
const crypto = require("node:crypto");
const { Server } = require("socket.io");
const { createClient } = require("redis");
const { createAdapter } = require("@socket.io/redis-adapter");

const server = http.createServer();
const io = new Server(server, {
    path: "/api/socket-io/socket.io",
    transports: ["websocket"],
    cors: { origin: true, credentials: true }
});

let redisClientsPromise;

async function getRedisClients() {
    if (!process.env.REDIS_URL) {
        throw new Error("REDIS_URL is not configured.");
    }

    if (!redisClientsPromise) {
        const pubClient = createClient({ url: process.env.REDIS_URL });
        const subClient = pubClient.duplicate();

        pubClient.on("error", (error) => console.error("B2B Redis publisher error:", error));
        subClient.on("error", (error) => console.error("B2B Redis subscriber error:", error));

        redisClientsPromise = Promise.all([
            pubClient.connect(),
            subClient.connect()
        ]).then(() => {
            io.adapter(createAdapter(pubClient, subClient));
            console.log("B2B Redis adapter ready.");
            return { pubClient, subClient };
        }).catch((error) => {
            redisClientsPromise = null;
            throw error;
        });
    }

    return redisClientsPromise;
}

io.use(async (_socket, next) => {
    try {
        await getRedisClients();
        next();
    } catch (error) {
        console.error("B2B signaling initialization failed:", error);
        next(new Error("Signaling service is temporarily unavailable. Please try again."));
    }
});

function generateRoomCode() {
    const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 6; i++) {
        code += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return code;
}

const RELEASE_LOCK_SCRIPT = `
    if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
    end
    return 0
`;

async function withRoomLock(roomCode, callback) {
    const { pubClient } = await getRedisClients();
    const lockKey = `b2b:room-lock:${roomCode}`;
    const token = crypto.randomUUID();
    const acquired = await pubClient.set(lockKey, token, { NX: true, PX: 5000 });

    if (!acquired) {
        throw new Error("This room is busy. Please try again.");
    }

    try {
        return await callback();
    } finally {
        await pubClient.eval(RELEASE_LOCK_SCRIPT, {
            keys: [lockKey],
            arguments: [token]
        });
    }
}

io.on("connection", (socket) => {
    console.log("B2B client connected:", socket.id);

    socket.on("create-room", async () => {
        try {
            for (let attempt = 0; attempt < 10; attempt++) {
                const roomCode = generateRoomCode();
                const created = await withRoomLock(roomCode, async () => {
                    const members = await io.in(roomCode).fetchSockets();
                    if (members.length !== 0) return false;

                    await socket.join(roomCode);
                    socket.data.roomCode = roomCode;
                    socket.emit("room-created", { roomCode });
                    return true;
                });

                if (created) {
                    console.log("B2B room created:", roomCode);
                    return;
                }
            }

            socket.emit("join-error", { message: "Could not create a room. Please try again." });
        } catch (error) {
            console.error("B2B create-room error:", error);
            socket.emit("join-error", { message: error.message || "Could not create a room." });
        }
    });

    socket.on("join-room", async (requestedCode) => {
        const roomCode = String(requestedCode || "").trim().toUpperCase();

        if (!/^[A-Z0-9]{6}$/.test(roomCode)) {
            socket.emit("join-error", { message: "Please enter a valid 6-character room code." });
            return;
        }

        try {
            await withRoomLock(roomCode, async () => {
                const members = await io.in(roomCode).fetchSockets();

                if (members.length === 0) {
                    socket.emit("join-error", { message: "Room does not exist." });
                    return;
                }

                if (members.length >= 2) {
                    socket.emit("join-error", { message: "Room is already full." });
                    return;
                }

                await socket.join(roomCode);
                socket.data.roomCode = roomCode;
                socket.emit("room-joined", { roomCode });
                socket.to(roomCode).emit("peer-joined");
                console.log("B2B client joined room:", roomCode);
            });
        } catch (error) {
            console.error("B2B join-room error:", error);
            socket.emit("join-error", { message: error.message || "Could not join the room." });
        }
    });

    socket.on("offer", (offer) => {
        if (socket.data.roomCode) socket.to(socket.data.roomCode).emit("offer", offer);
    });

    socket.on("answer", (answer) => {
        if (socket.data.roomCode) socket.to(socket.data.roomCode).emit("answer", answer);
    });

    socket.on("ice-candidate", (candidate) => {
        if (socket.data.roomCode) socket.to(socket.data.roomCode).emit("ice-candidate", candidate);
    });

    socket.on("disconnect", () => {
        console.log("B2B client disconnected:", socket.id);
        if (socket.data.roomCode) socket.to(socket.data.roomCode).emit("peer-left");
    });
});

module.exports = server;
