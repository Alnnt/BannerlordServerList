class BannerlordApi {
    constructor({ appId, appVersion, playerName, url, loginUrl }) {
        this.appId = appId;
        this.appVersion = appVersion;
        this.playerName = playerName;
        this.url = url;
        this.loginUrl = loginUrl;
    }

    async initializeSession({ appTicket, externalAccessToken, steamId64 }) {
        const payload = {
            MessageType: 0,
            SessionCredentials: null,
            Message: {
                _type: "Messages.FromClient.ToLobbyServer.InitializeSession",
                PlayerId: { _playerId: `2.0.0.${steamId64}` },
                PlayerName: this.playerName,
                AccessObject: {
                    UserName: this.playerName,
                    ExternalAccessToken: externalAccessToken,
                    AppId: this.appId,
                    AppTicket: appTicket,
                    Type: "Steam"
                },
                ApplicationVersion: { _version: this.appVersion },
                LoadedModules: [],
                PeerId: { _peerId: `2.0.0 .${steamId64}` }
            },
            UserCertificate: null,
            TypeName: "TaleWorlds.Diamond.Rest.RestObjectRequestMessage"
        };

        const data = await this.post(payload, this.loginUrl);
        if (!data?.successful) {
            throw new Error(`InitializeSession failed: ${data?.successfulReason || "unknown reason"}`);
        }

        const result = data?.functionResult?._functionResult;
        const sessionKey = result?.SessionKey?._guid;
        const peerId = result?.PeerId?._peerId;
        const userCertificate = data?.userCertificate;

        if (!sessionKey || !peerId || !userCertificate) {
            throw new Error("InitializeSession response is missing required fields");
        }

        return {
            session: { peerId, sessionKey, userCertificate }
        };
    }

    async sendHeartbeat(session) {
        const payload = {
            ...this.buildSessionPayload(session),
            TypeName: "TaleWorlds.Diamond.Rest.AliveMessage"
        };
        return this.post(payload);
    }

    async fetchServerList(session) {
        const payload = {
            MessageType: 2,
            ...this.buildSessionPayload(session),
            Message: { _type: "Messages.FromClient.ToLobbyServer.RequestCustomGameServerListMessage" },
            TypeName: "TaleWorlds.Diamond.Rest.RestObjectRequestMessage"
        };
        return this.post(payload);
    }

    buildSessionPayload(session) {
        return {
            SessionCredentials: {
                PeerId: { _peerId: session.peerId },
                SessionKey: { _guid: session.sessionKey }
            },
            UserCertificate: session.userCertificate
        };
    }

    async post(payload, url = this.url) {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload)
        });

        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        return res.json();
    }
}

module.exports = { BannerlordApi };
