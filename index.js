const dotenv = require('dotenv');
const path = require('path');

const env = process.env.ENVIRONMENT || 'dev';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

dotenv.config({
  path: path.resolve(process.cwd(), `.env.${env}`),
  override: true
});

const config = require("./src/config");
const { BannerlordApi } = require("./src/bannerlordApi");
const { createHttpServer } = require("./src/httpServer");
const { SessionManager } = require("./src/sessionManager");
const { SteamGateway } = require("./src/steamGateway");
const { ProxyResolver } = require("./src/proxy");

const steamGateway = new SteamGateway({
    accountName: process.env.STEAM_ACCOUNTNAME,
    appId: config.APP_ID,
    password: process.env.STEAM_PASSWORD
});

// Lobby API traffic follows the Windows system proxy (Steam itself stays direct).
const proxyResolver = new ProxyResolver({
    proxyUrl: config.PROXY_URL,
    targetUrl: config.BANNERLORD_LOGIN_URL
});

const bannerlordApi = new BannerlordApi({
    appId: config.APP_ID,
    appVersion: config.APP_VERSION,
    playerName: config.PLAYER_NAME,
    url: config.BANNERLORD_API_URL,
    loginUrl: config.BANNERLORD_LOGIN_URL,
    proxyResolver
});

const sessionManager = new SessionManager({
    heartbeatIntervalMs: config.HEARTBEAT_INTERVAL_MS,
    pollIntervalMs: config.POLL_INTERVAL_MS,
    reloginRetryIntervalMs: config.RELOGIN_RETRY_INTERVAL_MS,
    bannerlordApi,
    steamGateway
});

// Detect the proxy in the background so the first lobby request is not delayed by the probe.
proxyResolver.resolve().catch(() => {});

const server = createHttpServer(sessionManager);

server.listen(config.PORT, "0.0.0.0", () => {
    console.log(`HTTP Server running on port ${config.PORT}...`);
});

console.log(`[Steam] Logging in username: ${process.env.STEAM_ACCOUNTNAME || "(missing STEAM_ACCOUNTNAME)"}`);
steamGateway.logOn({
    onError: (err) => {
        console.error(`[Steam] Error: ${err.message}`);
    },
    onLoggedOn: async (client) => {
        console.log(`[Steam] Logged into Steam as ${client.steamID.getSteamID64()}`);
        // steamGateway.setPresence();
        sessionManager.startLoops();
        try {
            await sessionManager.initializeFromSteam();
            await sessionManager.refreshServers();
        } catch (err) {
            console.error(`[Session] Initial bootstrap failed: ${err.message}`);
        }
    }
});
