class SessionManager {
    constructor({ heartbeatIntervalMs, pollIntervalMs, bannerlordApi, steamGateway }) {
        this.heartbeatIntervalMs = heartbeatIntervalMs;
        this.pollIntervalMs = pollIntervalMs;
        this.bannerlordApi = bannerlordApi;
        this.steamGateway = steamGateway;

        this.session = null;
        this.servers = {};
        this.lastUpdate = null;
        this.heartbeatTimer = null;
        this.pollTimer = null;
    }

    async initializeFromSteam() {
        const steamId64 = this.steamGateway.getSteamId64();
        if (!steamId64) {
            throw new Error("Steam client is not logged on yet, steamID64 is unavailable");
        }

        const externalAccessToken = await this.steamGateway.getExternalAccessToken();
        const appTicket = await this.steamGateway.getAppTicket();
        const { session } = await this.bannerlordApi.initializeSession({
            appTicket,
            externalAccessToken,
            steamId64
        });

        this.session = session;
        console.log("[Session] Initialized");
    }

    async sendHeartbeat() {
        if (!this.session) {
            return;
        }

        try {
            const data = await this.bannerlordApi.sendHeartbeat(this.session);
            this.updateCertificate(data);
        } catch (_) {
            // Ignore transient heartbeat failures
        }
    }

    async refreshServers() {
        if (!this.session) {
            return;
        }

        try {
            const data = await this.bannerlordApi.fetchServerList(this.session);
            this.updateCertificate(data);

            if (!data?.successful) {
                return;
            }

            const list = data?.functionResult?._functionResult?.AvailableCustomGames?.customGameServerInfos || [];
            const map = {};
            for (const server of list) {
                map[`${server.address}:${server.port}`] = server;
            }

            this.servers = map;
            this.lastUpdate = this.formatLocalTime(new Date());
            console.log(`[${this.lastUpdate}][Poller] Updated ${Object.keys(map).length} servers`);
        } catch (err) {
            console.error(`[${this.formatLocalTime(new Date())}][Poller] Refresh failed: ${err.message}`);
        }
    }

    startLoops() {
        if (!this.heartbeatTimer) {
            this.heartbeatTimer = setInterval(() => {
                this.sendHeartbeat();
            }, this.heartbeatIntervalMs);
        }

        if (!this.pollTimer) {
            this.pollTimer = setInterval(() => {
                this.refreshServers();
            }, this.pollIntervalMs);
        }
    }

    getServer(address) {
        return this.servers[address] || null;
    }

    getServerList() {
        return Object.values(this.servers);
    }

    getLastUpdate() {
        return this.lastUpdate;
    }

    getStatus() {
        return {
            session_active: this.session !== null,
            cached_servers_count: Object.keys(this.servers).length,
            last_update_ts: this.lastUpdate
        };
    }

    updateCertificate(data) {
        if (data?.userCertificate && this.session) {
            this.session.userCertificate = data.userCertificate;
        }
    }

    formatLocalTime(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        const hours = String(date.getHours()).padStart(2, "0");
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const seconds = String(date.getSeconds()).padStart(2, "0");
        return `${year}/${month}/${day} ${hours}:${minutes}:${seconds}`;
    }
}

module.exports = { SessionManager };
