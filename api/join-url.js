module.exports = (req, res) => {
    const roomCode = String(req.query.room || "").trim().toUpperCase();

    if (!/^[A-Z0-9]{6}$/.test(roomCode)) {
        return res.status(400).json({ message: "Invalid room code." });
    }

    const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const protocol = forwardedProto || "https";
    const host = req.headers["x-forwarded-host"] || req.headers.host;

    if (!host) {
        return res.status(400).json({ message: "Could not determine the public host." });
    }

    return res.status(200).json({
        url: `${protocol}://${host}/?room=${encodeURIComponent(roomCode)}`
    });
};
