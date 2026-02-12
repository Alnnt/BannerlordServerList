const SteamUser = require("steam-user");

class SteamGateway {
    constructor({ accountName, appId, password }) {
        this.accountName = accountName;
        this.appId = appId;
        this.password = password;
        this.client = new SteamUser();
    }

    logOn({ onError, onLoggedOn }) {
        this.client.on("loggedOn", () => onLoggedOn(this.client));
        this.client.on("error", onError);
        this.client.logOn({
            accountName: this.accountName,
            password: this.password
        });
    }

    async getExternalAccessToken() {
        const { sessionTicket } = await this.client.createAuthSessionTicket(this.appId);
        const padded = Buffer.alloc(1024);
        sessionTicket.copy(padded);
        return padded.toString("hex");
    }

    getAppTicket() {
        return new Promise((resolve, reject) => {
            this.client.getEncryptedAppTicket(this.appId, 2048, (err, appTicket) => {
                if (err) {
                    reject(err);
                    return;
                }

                const padded = Buffer.alloc(2048);
                appTicket.copy(padded);
                resolve(padded.toString("hex").toUpperCase());
            });
        });
    }

    getSteamId64() {
        return this.client.steamID?.getSteamID64() || null;
    }

    setPresence() {
        this.client.setPersona(SteamUser.EPersonaState.Online);
        this.client.gamesPlayed(this.appId, true);
    }
}

module.exports = { SteamGateway };
