"use strict";

// One request per worker. No inherited HTTP agent, redirects or browser proxy.
const { parentPort, workerData } = require("worker_threads");
const http = require("http");
const request = http.request(workerData.params, response => {
    const chunks = [];
    let size = 0;
    response.on("data", chunk => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
            request.destroy(new Error("Response too large"));
            return;
        }
        chunks.push(chunk);
    });
    response.on("error", failed);
    response.on("end", () => parentPort.postMessage({
        status: response.statusCode, body: Buffer.concat(chunks).toString("utf8")
    }));
});
function failed(error) { parentPort.postMessage({ error: error.code || "HTTP_ERROR" }); }
request.on("error", failed);
request.end(workerData.body);
