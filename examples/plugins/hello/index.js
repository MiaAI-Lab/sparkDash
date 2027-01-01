export function register({ router, getSparks, log }) {
  router.get("/greeting", (_req, res) => {
    res.json({ text: "Hello from the plugin", machines: getSparks().map((spark) => spark.name) });
  });
  log("ready");
}
