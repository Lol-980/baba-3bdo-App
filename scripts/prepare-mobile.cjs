const fs = require("node:fs");
fs.mkdirSync("dist", { recursive: true });
for (const path of ["index.html", "styles", "assets", "scripts/app.js", "scripts/billing.js"]) {
  fs.cpSync(path, "dist/" + path, { recursive: true });
}
