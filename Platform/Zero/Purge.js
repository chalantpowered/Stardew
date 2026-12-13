// Clears jsDelivr's cached copies of the files that move on every push.
// Run after pushing:  node Platform/Zero/Purge.js
const Config = require("./Config.js");

const Paths = [Config.Source.Manifest, "Launcher.html"];

(async function () {
  const Base = "https://purge.jsdelivr.net/gh/" + Config.Source.Repo + "@" + Config.Source.Branch + "/";
  for (const Name of Paths) {
    try {
      const Response = await fetch(Base + Name);
      console.log("Purge " + Name + ": " + Response.status);
    } catch (Failure) {
      console.log("Purge " + Name + " failed: " + Failure.message);
    }
  }
})();
