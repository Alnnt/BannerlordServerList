const APP_ID = 261550;
const BANNERLORD_LOBBY_URL = "https://lobby-even.bannerlord-services-3.net";
const BANNERLORD_API_URL = `${BANNERLORD_LOBBY_URL}/Data/ProcessMessage`;
const BANNERLORD_LOGIN_URL = `${BANNERLORD_LOBBY_URL}/Data/Login`;
const PORT = Number(process.env.PORT || 5000);
const POLL_INTERVAL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const RELOGIN_RETRY_INTERVAL_MS = 10 * 60_000;
const APP_VERSION = process.env.BANNERLORD_VERSION || "v1.4.8.119303";
const PLAYER_NAME = process.env.BANNERLORD_NAME || process.env.STEAM_ACCOUNTNAME || "Player";

module.exports = {
    APP_ID,
    APP_VERSION,
    BANNERLORD_API_URL,
    BANNERLORD_LOGIN_URL,
    HEARTBEAT_INTERVAL_MS,
    PLAYER_NAME,
    POLL_INTERVAL_MS,
    PORT,
    RELOGIN_RETRY_INTERVAL_MS
};
