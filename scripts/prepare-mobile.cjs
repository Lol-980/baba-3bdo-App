const fs = require("node:fs");
fs.mkdirSync("dist", { recursive: true });
for (const path of ["index.html", "styles", "assets", "scripts/app.js", "scripts/billing.js", "scripts/operations.js", "scripts/contacts.js", "scripts/keyboard.js"]) {
  fs.cpSync(path, "dist/" + path, { recursive: true });
}
