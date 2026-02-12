const http = require("http");

function json(res, statusCode, data) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
}

function createHttpServer(sessionManager) {
    return http.createServer(async (req, res) => {
        const url = new URL(req.url, `http://${req.headers.host}`);

        if (req.method === "GET" && url.pathname === "/server") {
            const address = url.searchParams.get("address");
            if (!address) {
                json(res, 400, { error: "Missing address parameter" });
                return;
            }

            const server = sessionManager.getServer(address);
            if (server) {
                json(res, 200, { status: "found", data: server, lastUpdate: sessionManager.getLastUpdate() });
            } else {
                json(res, 404, { status: "not_found", data: null, lastUpdate: sessionManager.getLastUpdate() });
            }
            return;
        }

        if (req.method === "GET" && url.pathname === "/server_list") {
            json(res, 200, { status: "ok", data: sessionManager.getServerList(), lastUpdate: sessionManager.getLastUpdate() });
            return;
        }

        if (req.method === "GET" && url.pathname === "/status") {
            json(res, 200, sessionManager.getStatus());
            return;
        }

        json(res, 404, { error: "Not Found" });
    });
}

module.exports = { createHttpServer };
