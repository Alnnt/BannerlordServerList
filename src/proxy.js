const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const os = require("os");
const path = require("path");
const tls = require("tls");
const { execFile } = require("child_process");

const INTERNET_SETTINGS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const DEFAULT_TUNNEL_TIMEOUT_MS = 10_000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60_000;
const DISABLED_VALUES = new Set(["none", "off", "no", "direct", "false", "0"]);

// Request TLS options that have to be carried over to the TLS socket created inside the tunnel.
const TLS_OPTION_KEYS = [
    "ALPNProtocols",
    "ca",
    "cert",
    "checkServerIdentity",
    "ciphers",
    "crl",
    "dhparam",
    "ecdhCurve",
    "honorCipherOrder",
    "key",
    "maxVersion",
    "minDHSize",
    "minVersion",
    "passphrase",
    "pfx",
    "rejectUnauthorized",
    "secureOptions",
    "secureProtocol",
    "servername"
];

function toRawString(value) {
    return value === null || value === undefined ? "" : String(value).trim();
}

function isProxyDisabled(value) {
    const raw = toRawString(value).toLowerCase();
    return raw !== "" && DISABLED_VALUES.has(raw);
}

// Accepts "127.0.0.1:7890", "http://user:pass@127.0.0.1:7890", ... and returns a normalized url, or null.
function normalizeProxyUrl(value) {
    const raw = toRawString(value);
    if (!raw || isProxyDisabled(raw)) {
        return null;
    }

    const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;

    let parsed;
    try {
        parsed = new URL(withScheme);
    } catch (_) {
        return null;
    }

    if (parsed.protocol !== "http:" || !parsed.hostname) {
        return null;
    }

    if (!parsed.port) {
        parsed.port = "80";
    }

    return parsed.toString().replace(/\/$/, "");
}

// Parses the output of: reg query "HKCU\...\Internet Settings"
function parseRegQueryOutput(text) {
    const values = {};

    for (const line of String(text || "").split(/\r?\n/)) {
        const match = /^\s+(\S+)\s+(REG_[A-Z_]+)\s+(.*)$/.exec(line);
        if (match) {
            values[match[1].toLowerCase()] = match[3].trim();
        }
    }

    const proxyEnable = values.proxyenable;

    return {
        enabled: proxyEnable === "0x1" || proxyEnable === "1",
        proxyServer: values.proxyserver || null,
        proxyOverride: values.proxyoverride || null,
        autoConfigUrl: values.autoconfigurl || null,
        source: "Windows registry"
    };
}

// Windows stores either "host:port" or "http=host:port;https=host:port;socks=host:port".
function parseProxyServer(value) {
    const raw = toRawString(value);
    if (!raw) {
        return null;
    }

    if (!raw.includes("=")) {
        return { all: raw, http: null, https: null, socks: null };
    }

    const parsed = { all: null, http: null, https: null, socks: null };
    for (const part of raw.split(";")) {
        const [scheme, address] = part.split("=");
        const key = toRawString(scheme).toLowerCase();
        if (address && (key === "http" || key === "https" || key === "socks")) {
            parsed[key] = toRawString(address);
        }
    }

    return parsed;
}

// The lobby API is https, so an "https=" entry wins; SOCKS-only settings cannot be used.
function pickHttpProxyUrl(value) {
    const parsed = parseProxyServer(value);
    if (!parsed) {
        return { url: null, reason: "empty" };
    }

    const candidate = parsed.https || parsed.http || parsed.all;
    if (!candidate) {
        return { url: null, reason: parsed.socks ? "socks-only" : "empty" };
    }

    const url = normalizeProxyUrl(candidate);
    return url ? { url, reason: "ok" } : { url: null, reason: "unsupported" };
}

function isLocalHostname(host) {
    return host === "localhost" || host === "::1" || host.startsWith("127.") || !host.includes(".");
}

function wildcardMatch(host, pattern) {
    if (!pattern.includes("*")) {
        return host === pattern;
    }

    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(host);
}

// System proxy bypass list, e.g. "localhost;127.*;192.168.*;<local>".
function matchesProxyOverride(host, port, overrideValue) {
    const raw = toRawString(overrideValue);
    if (!raw || !host) {
        return false;
    }

    const target = host.toLowerCase();
    return raw.split(";").map((entry) => entry.trim().toLowerCase()).filter(Boolean).some((entry) => {
        if (entry === "<local>") {
            return isLocalHostname(target);
        }

        const separator = entry.lastIndexOf(":");
        const hasPort = separator > -1 && /^\d+$/.test(entry.slice(separator + 1));
        const entryHost = hasPort ? entry.slice(0, separator) : entry;
        const entryPort = hasPort ? Number(entry.slice(separator + 1)) : null;

        if (entryPort && entryPort !== port) {
            return false;
        }

        return wildcardMatch(target, entryHost);
    });
}

// --- system proxy discovery -------------------------------------------------
// Every reader returns { enabled, proxyServer, proxyOverride, autoConfigUrl, source },
// or null when the setting cannot be read at all.
//   proxyServer uses the Windows format: "host:port" or "http=host:port;https=host:port".

// Windows (WinINET): the toggle behind the Clash/v2rayN "system proxy" switch.
function readWindowsSystemProxy({ exec = execFile, platform = process.platform } = {}) {
    return new Promise((resolve) => {
        if (platform !== "win32") {
            resolve(null);
            return;
        }

        try {
            exec("reg", ["query", INTERNET_SETTINGS_KEY], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
                resolve(err ? null : parseRegQueryOutput(stdout));
            });
        } catch (_) {
            // Spawning can fail outright (blocked process creation); treat it as "no system proxy".
            resolve(null);
        }
    });
}

function unquoteGvariant(value) {
    const raw = toRawString(value);
    const match = /^'(.*)'$/s.exec(raw);
    return match ? match[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\") : raw;
}

function parseGvariantArray(value) {
    const matches = toRawString(value).match(/'((?:[^'\\]|\\.)*)'/g) || [];
    return matches.map((entry) => entry.slice(1, -1)).filter(Boolean);
}

// "org.gnome.system.proxy.http host '127.0.0.1'" -> { "http.host": "'127.0.0.1'" }
function parseGsettingsOutput(text) {
    const values = {};

    for (const line of String(text || "").split(/\r?\n/)) {
        const match = /^org\.gnome\.system\.proxy(?:\.([\w-]+))?\s+([\w-]+)\s+(.+)$/.exec(line.trim());
        if (match) {
            values[`${match[1] ? `${match[1]}.` : ""}${match[2]}`] = match[3].trim();
        }
    }

    return values;
}

function gsettingsProxyAddress(values, protocol) {
    const host = unquoteGvariant(values[`${protocol}.host`]);
    const port = Number(toRawString(values[`${protocol}.port`])) || 0;
    return host && port ? `${host}:${port}` : null;
}

function parseGsettingsSettings(stdout) {
    const values = parseGsettingsOutput(stdout);
    const source = "GNOME gsettings";
    const mode = unquoteGvariant(values.mode);

    if (mode !== "manual") {
        return {
            enabled: false,
            proxyServer: null,
            proxyOverride: null,
            autoConfigUrl: mode === "auto" ? unquoteGvariant(values["autoconfig-url"]) || "auto" : null,
            source
        };
    }

    const http = gsettingsProxyAddress(values, "http");
    const https = unquoteGvariant(values["use-same-proxy"]) === "true" ? http : gsettingsProxyAddress(values, "https");
    const entries = [];
    if (http) {
        entries.push(`http=${http}`);
    }
    if (https) {
        entries.push(`https=${https}`);
    }

    return {
        enabled: entries.length > 0,
        proxyServer: entries.join(";") || null,
        proxyOverride: parseGvariantArray(values["ignore-hosts"]).join(";"),
        autoConfigUrl: null,
        source
    };
}

// GNOME/GTK - what clash-verge-rev, mihomo-party and friends flip on Linux desktops.
function readGnomeSystemProxy({ exec = execFile } = {}) {
    return new Promise((resolve) => {
        try {
            exec("gsettings", ["list-recursively", "org.gnome.system.proxy"], { timeout: 5000 }, (err, stdout) => {
                resolve(err ? null : parseGsettingsSettings(stdout));
            });
        } catch (_) {
            // No D-Bus session (headless/systemd service) -> gsettings is simply unavailable.
            resolve(null);
        }
    });
}

// KDE Plasma: ~/.config/kioslaverc, section [Proxy Settings].
function parseKioslaverc(text) {
    const values = {};
    let inProxySection = false;

    for (const line of String(text || "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
            continue;
        }

        const section = /^\[(.+)\]$/.exec(trimmed);
        if (section) {
            inProxySection = section[1].trim().toLowerCase() === "proxy settings";
            continue;
        }

        if (!inProxySection) {
            continue;
        }

        const separator = trimmed.indexOf("=");
        if (separator > 0) {
            values[trimmed.slice(0, separator).trim().toLowerCase()] = trimmed.slice(separator + 1).trim();
        }
    }

    return values;
}

function readKdeSystemProxy({ configPath, env = process.env } = {}) {
    const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const file = configPath || path.join(base, "kioslaverc");

    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    } catch (_) {
        return null;
    }

    const values = parseKioslaverc(text);
    if (!Object.keys(values).length) {
        return null;
    }

    const source = "KDE kioslaverc";
    const type = toRawString(values.proxytype);

    if (type !== "1") {
        return {
            enabled: false,
            proxyServer: null,
            proxyOverride: null,
            autoConfigUrl: type === "2" || type === "3" ? toRawString(values["proxy config script"]) || "auto" : null,
            source
        };
    }

    const entries = [];
    if (toRawString(values.httpproxy)) {
        entries.push(`http=${values.httpproxy}`);
    }
    if (toRawString(values.httpsproxy)) {
        entries.push(`https=${values.httpsproxy}`);
    }

    return {
        enabled: entries.length > 0,
        proxyServer: entries.join(";") || null,
        proxyOverride: toRawString(values.noproxyfor).split(",").map((entry) => entry.trim()).filter(Boolean).join(";"),
        autoConfigUrl: null,
        source
    };
}

// Linux has no single system proxy setting: check the two the mihomo/clash clients configure.
// (TUN mode needs none of this - direct traffic is already routed through mihomo.)
async function readLinuxSystemProxy({ exec = execFile } = {}) {
    const gnome = await readGnomeSystemProxy({ exec });
    if (gnome && gnome.enabled) {
        return gnome;
    }

    const kde = readKdeSystemProxy();
    if (kde && kde.enabled) {
        return kde;
    }

    return gnome || kde || null;
}

function readSystemProxy({ exec = execFile, platform = process.platform } = {}) {
    if (platform === "win32") {
        return readWindowsSystemProxy({ exec, platform });
    }

    if (platform === "linux") {
        return readLinuxSystemProxy({ exec });
    }

    return Promise.resolve(null);
}

async function detectSystemProxy({ host, port, systemProxyReader = readSystemProxy, platform = process.platform } = {}) {
    const settings = await systemProxyReader();

    if (!settings) {
        const supported = platform === "win32" || platform === "linux";
        return { url: null, reason: supported ? "unavailable" : "unsupported-platform" };
    }

    if (!settings.enabled) {
        return { url: null, reason: settings.autoConfigUrl ? "pac" : "disabled", source: settings.source };
    }

    if (matchesProxyOverride(host, port, settings.proxyOverride)) {
        return { url: null, reason: "bypassed", source: settings.source };
    }

    const picked = pickHttpProxyUrl(settings.proxyServer);
    return { url: picked.url, reason: picked.reason === "ok" ? "enabled" : picked.reason, source: settings.source };
}

function authorityOf(host, port) {
    return `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

function proxyAuthorizationHeader(proxy) {
    if (!proxy.username && !proxy.password) {
        return {};
    }

    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    return { "Proxy-Authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

// Opens a CONNECT tunnel through the proxy and resolves with the raw tunnelled socket.
function openTunnel({ proxyUrl, host, port, timeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS }) {
    return new Promise((resolve, reject) => {
        const proxy = new URL(proxyUrl);
        const proxyLabel = `${proxy.hostname}:${proxy.port}`;
        const authority = authorityOf(host, port);

        let request;
        try {
            request = http.request({
                host: proxy.hostname,
                port: Number(proxy.port) || 80,
                method: "CONNECT",
                path: authority,
                headers: { Host: authority, ...proxyAuthorizationHeader(proxy) },
                agent: false
            });
        } catch (err) {
            reject(new Error(`Invalid proxy ${proxyUrl}: ${err.message}`));
            return;
        }

        let settled = false;
        const fail = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            request.destroy();
            err.isProxyError = true;
            reject(err);
        };

        request.setTimeout(timeoutMs, () => fail(new Error(`Proxy ${proxyLabel} did not answer within ${timeoutMs}ms`)));
        request.on("error", (err) => fail(new Error(`Proxy ${proxyLabel} connection failed: ${err.message}`)));
        request.once("connect", (response, socket, head) => {
            if (response.statusCode !== 200) {
                socket.destroy();
                fail(new Error(`Proxy ${proxyLabel} refused CONNECT ${authority} with HTTP ${response.statusCode}`));
                return;
            }

            if (settled) {
                socket.destroy();
                return;
            }

            settled = true;
            request.removeAllListeners();
            request.setTimeout(0);

            if (head && head.length) {
                socket.unshift(head);
            }

            resolve(socket);
        });

        request.end();
    });
}

// Only used to log whether the proxy can actually reach the lobby host.
function probeHttpProxy(proxyUrl, host, port, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
    return new Promise((resolve) => {
        if (!host) {
            resolve(false);
            return;
        }

        let proxy;
        try {
            proxy = new URL(proxyUrl);
        } catch (_) {
            resolve(false);
            return;
        }

        const authority = authorityOf(host, port);

        let settled = false;
        const finish = (usable) => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(usable);
        };

        let request;
        try {
            request = http.request({
                host: proxy.hostname,
                port: Number(proxy.port) || 80,
                method: "CONNECT",
                path: authority,
                headers: { Host: authority, ...proxyAuthorizationHeader(proxy) },
                agent: false
            });
        } catch (_) {
            finish(false);
            return;
        }

        request.setTimeout(timeoutMs, () => {
            request.destroy();
            finish(false);
        });
        request.on("error", () => finish(false));
        request.once("connect", (response, socket) => {
            socket.destroy();
            finish(response.statusCode === 200);
        });
        request.end();
    });
}

function pickTlsOptions(options) {
    const picked = {};
    for (const key of TLS_OPTION_KEYS) {
        if (options[key] !== undefined) {
            picked[key] = options[key];
        }
    }
    return picked;
}

// https.Agent that reaches the target through an HTTP proxy (TLS handshake happens inside the tunnel).
class HttpsOverProxyAgent extends https.Agent {
    constructor(proxyUrl, options = {}) {
        const { tunnelTimeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, ...agentOptions } = options;
        super({ keepAlive: true, ...agentOptions });
        this.proxyUrl = proxyUrl;
        this.tunnelTimeoutMs = tunnelTimeoutMs;
    }

    createConnection(options, callback) {
        const host = options.host || options.hostname;

        openTunnel({
            proxyUrl: this.proxyUrl,
            host,
            port: Number(options.port) || 443,
            timeoutMs: this.tunnelTimeoutMs
        }).then((socket) => {
            const servername = options.servername || (net.isIP(host) ? undefined : host);
            const tlsSocket = tls.connect({ ...pickTlsOptions(options), socket, servername });

            let settled = false;
            const done = (err, result) => {
                if (settled) {
                    return;
                }
                settled = true;
                callback(err, result);
            };

            tlsSocket.once("error", (err) => done(err));
            tlsSocket.once("secureConnect", () => done(null, tlsSocket));
        }).catch((err) => callback(err));
    }
}

// http.Agent that reaches the target through an HTTP proxy (plain HTTP inside the tunnel).
class HttpOverProxyAgent extends http.Agent {
    constructor(proxyUrl, options = {}) {
        const { tunnelTimeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, ...agentOptions } = options;
        super({ keepAlive: true, ...agentOptions });
        this.proxyUrl = proxyUrl;
        this.tunnelTimeoutMs = tunnelTimeoutMs;
    }

    createConnection(options, callback) {
        openTunnel({
            proxyUrl: this.proxyUrl,
            host: options.host || options.hostname,
            port: Number(options.port) || 80,
            timeoutMs: this.tunnelTimeoutMs
        }).then((socket) => callback(null, socket), (err) => callback(err));
    }
}

function createProxyAgent(proxyUrl, protocol) {
    return protocol === "https:"
        ? new HttpsOverProxyAgent(proxyUrl)
        : new HttpOverProxyAgent(proxyUrl);
}

// Decides whether lobby API traffic uses a proxy:
//   1. BANNERLORD_PROXY / HTTPS_PROXY / HTTP_PROXY when set ("none" forces a direct connection),
//   2. otherwise the Windows system proxy - used when it is on, direct when it is off.
class ProxyResolver {
    constructor({
        proxyUrl = null,
        targetUrl,
        probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
        systemProxyReader = readSystemProxy,
        platform = process.platform,
        logger = console
    } = {}) {
        const raw = toRawString(proxyUrl);
        const target = targetUrl ? new URL(targetUrl) : null;

        this.rawProxyUrl = raw;
        this.disabled = isProxyDisabled(raw);
        this.explicitProxyUrl = this.disabled ? null : normalizeProxyUrl(raw);
        this.targetHost = target ? target.hostname : null;
        this.targetPort = target ? Number(target.port) || (target.protocol === "http:" ? 80 : 443) : 443;
        this.probeTimeoutMs = probeTimeoutMs;
        this.systemProxyReader = systemProxyReader;
        this.platform = platform;
        this.logger = logger;

        this.cachedProxyUrl = undefined;
        this.cachedAt = 0;
        this.pending = null;
    }

    async resolve() {
        const cached = this.cachedProxyUrl;
        if (cached !== undefined && (cached || Date.now() - this.cachedAt < NEGATIVE_CACHE_TTL_MS)) {
            return cached;
        }

        if (!this.pending) {
            this.pending = this.detect()
                .then((proxyUrl) => {
                    this.cachedProxyUrl = proxyUrl;
                    this.cachedAt = Date.now();
                    return proxyUrl;
                })
                .finally(() => {
                    this.pending = null;
                });
        }

        return this.pending;
    }

    // Forces a fresh detection on the next resolve() (used when a proxied request fails).
    invalidate() {
        this.cachedProxyUrl = undefined;
        this.cachedAt = 0;
    }

    async detect() {
        if (this.disabled) {
            this.logger.log("[Proxy] Disabled by configuration, lobby API connects directly");
            return null;
        }

        if (this.rawProxyUrl && !this.explicitProxyUrl) {
            this.logger.warn(`[Proxy] Unsupported proxy "${this.rawProxyUrl}", only http:// HTTP proxies are supported`);
        }

        if (this.explicitProxyUrl) {
            if (this.isExcludedByNoProxy()) {
                this.logger.log(`[Proxy] ${this.targetHost} is listed in NO_PROXY, lobby API connects directly`);
                return null;
            }

            const reachable = await probeHttpProxy(this.explicitProxyUrl, this.targetHost, this.targetPort, this.probeTimeoutMs);
            if (reachable) {
                this.logger.log(`[Proxy] Configured HTTP proxy ${this.explicitProxyUrl} is used for the lobby API`);
            } else {
                this.logger.warn(`[Proxy] Configured HTTP proxy ${this.explicitProxyUrl} cannot reach ${this.targetHost} right now`);
            }

            return this.explicitProxyUrl;
        }

        let system;
        try {
            system = await detectSystemProxy({
                host: this.targetHost,
                port: this.targetPort,
                systemProxyReader: this.systemProxyReader,
                platform: this.platform
            });
        } catch (err) {
            this.logger.warn(`[Proxy] Reading the system proxy failed (${err.message}), lobby API connects directly`);
            return null;
        }

        switch (system.reason) {
            case "enabled": {
                const reachable = await probeHttpProxy(system.url, this.targetHost, this.targetPort, this.probeTimeoutMs);
                this.logger.log(`[Proxy] System proxy ${system.url} is on (${system.source}), lobby API requests go through it`);
                if (!reachable) {
                    this.logger.warn(`[Proxy] ${this.targetHost} is not reachable through ${system.url} right now, requests will fall back to a direct connection when they fail`);
                }
                return system.url;
            }
            case "bypassed":
                this.logger.log(`[Proxy] ${this.targetHost} is in the system proxy bypass list, lobby API connects directly`);
                break;
            case "disabled":
                this.logger.log(`[Proxy] System proxy is off (${system.source}), lobby API connects directly`);
                break;
            case "pac":
                this.logger.warn(`[Proxy] System proxy uses a PAC script (${system.source}), which is not supported, lobby API connects directly`);
                break;
            case "socks-only":
                this.logger.warn(`[Proxy] System proxy only offers SOCKS (${system.source}), which is not supported, lobby API connects directly`);
                break;
            case "unavailable":
                this.logger.log("[Proxy] No system proxy setting found, lobby API connects directly");
                break;
            case "unsupported-platform":
                this.logger.warn(`[Proxy] System proxy detection is not supported on ${this.platform}, set BANNERLORD_PROXY or HTTPS_PROXY to use a proxy`);
                break;
            default:
                this.logger.warn("[Proxy] System proxy setting could not be used, lobby API connects directly");
                break;
        }

        return null;
    }

    isExcludedByNoProxy() {
        const noProxy = toRawString(process.env.NO_PROXY || process.env.no_proxy).toLowerCase();
        if (!noProxy || !this.targetHost) {
            return false;
        }

        const host = this.targetHost.toLowerCase();
        return noProxy.split(",").map((entry) => entry.trim()).filter(Boolean).some((entry) => {
            if (entry === "*") {
                return true;
            }

            const separator = entry.lastIndexOf(":");
            const hasPort = separator > -1 && /^\d+$/.test(entry.slice(separator + 1));
            const entryHost = (hasPort ? entry.slice(0, separator) : entry).replace(/^\./, "");
            const entryPort = hasPort ? Number(entry.slice(separator + 1)) : null;

            if (entryPort && entryPort !== this.targetPort) {
                return false;
            }

            return host === entryHost || host.endsWith(`.${entryHost}`);
        });
    }
}

module.exports = {
    createProxyAgent,
    detectSystemProxy,
    isProxyDisabled,
    matchesProxyOverride,
    normalizeProxyUrl,
    parseGsettingsOutput,
    parseKioslaverc,
    parseProxyServer,
    parseRegQueryOutput,
    pickHttpProxyUrl,
    probeHttpProxy,
    readGnomeSystemProxy,
    readKdeSystemProxy,
    readLinuxSystemProxy,
    readSystemProxy,
    readWindowsSystemProxy,
    ProxyResolver
};
