const http = require("http");
const https = require("https");

const { createProxyAgent } = require("./proxy");

class BannerlordApi {
    constructor({ appId, appVersion, playerName, url, loginUrl, proxyResolver = null }) {
        this.appId = appId;
        this.appVersion = appVersion;
        this.playerName = playerName;
        this.url = url;
        this.loginUrl = loginUrl;
        this.proxyResolver = proxyResolver;
        this.agents = new Map();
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
        const proxyUrl = this.proxyResolver ? await this.proxyResolver.resolve() : null;

        try {
            return await this.sendRequest(url, payload, proxyUrl);
        } catch (err) {
            if (!proxyUrl || !err.isNetworkError) {
                throw err;
            }

            // The local proxy went away (or cannot reach the lobby server): drop it and retry directly once.
            console.warn(`[Proxy] Request through ${proxyUrl} failed (${err.message}), retrying without proxy`);
            this.proxyResolver.invalidate();
            return this.sendRequest(url, payload, null);
        }
    }

    sendRequest(url, payload, proxyUrl) {
        const target = new URL(url);
        const body = JSON.stringify(payload);
        const isTls = target.protocol !== "http:";
        const transport = isTls ? https : http;

        return new Promise((resolve, reject) => {
            const request = transport.request({
                protocol: target.protocol,
                hostname: target.hostname,
                port: Number(target.port) || (isTls ? 443 : 80),
                path: `${target.pathname}${target.search}`,
                method: "POST",
                agent: proxyUrl ? this.getProxyAgent(target.protocol, proxyUrl) : undefined,
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(body)
                }
            }, (response) => {
                const chunks = [];
                response.on("data", (chunk) => chunks.push(chunk));
                response.on("error", (err) => reject(markNetworkError(err)));
                response.on("aborted", () => reject(markNetworkError(new Error("Response aborted"))));
                response.on("end", () => {
                    if (response.statusCode < 200 || response.statusCode >= 300) {
                        const err = new Error(`HTTP ${response.statusCode}`);
                        err.statusCode = response.statusCode;
                        reject(err);
                        return;
                    }

                    try {
                        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                    } catch (err) {
                        reject(new Error(`Invalid JSON response: ${err.message}`));
                    }
                });
            });

            request.on("error", (err) => reject(markNetworkError(err)));
            request.end(body);
        });
    }

    getProxyAgent(protocol, proxyUrl) {
        const key = `${protocol}//${proxyUrl}`;
        if (!this.agents.has(key)) {
            this.agents.set(key, createProxyAgent(proxyUrl, protocol));
        }

        return this.agents.get(key);
    }
}

// Transport level failures (DNS, refused connection, dropped socket) are retried, HTTP errors are not.
function markNetworkError(err) {
    err.isNetworkError = true;
    return err;
}

module.exports = { BannerlordApi };
