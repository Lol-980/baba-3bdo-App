(() => {
  const keys = ["baba3bdo-v2", "baba3bdo-emp-v2", "baba3bdo-att-v2", "baba3bdo-cat-v2"];
  const backup = Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)]));
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "baba-3bdo-legacy.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
})();
