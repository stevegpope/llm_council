import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "cloudflare", "public");
const port = Number(process.env.PORT) || 3000;
const host = "0.0.0.0";

const app = express();

app.use(express.static(publicDir));

app.use((_req, res) => {
  res.sendFile(path.join(publicDir, "index.html"));
});

app.listen(port, host, () => {
  console.log(`LLM Council listening on http://${host}:${port}`);
});
