// pm2 process file for Covenza's bots.
//
//   covenza-heartbeat       Robinhood Chain heartbeat bot (MAINNET-READINESS item 16).
//                           Needs HEARTBEAT_PRIVATE_KEY; sends a transaction every few minutes.
//   covenza-timelock-watch  Admin-announcement watcher (security review S4). Read-only:
//                           no key, never sends a transaction. Alerts to the same Telegram chat.
//
//   npm install -g pm2
//   pm2 start ecosystem.config.js                                  start both (test networks)
//   pm2 start ecosystem.config.js --only covenza-timelock-watch    start only the watcher
//   pm2 start ecosystem.config.js --env mainnet                    production networks
//   pm2 logs covenza-timelock-watch                                follow a log
//   pm2 status                                                     is it running?
//   pm2 stop covenza-timelock-watch                                stop
//
// Secrets stay in the environment files, which the bots read themselves
// (production networks: only .env.mainnet / .env.robinhoodMainnet); nothing
// sensitive here.
module.exports = {
  apps: [
    {
      name: "covenza-heartbeat",
      script: "scripts/heartbeat-bot.js",
      env: { HEARTBEAT_NETWORK: "robinhoodTestnet" },
      env_mainnet: { HEARTBEAT_NETWORK: "robinhoodMainnet" },   // pm2 start ecosystem.config.js --env mainnet
      autorestart: true,
      // A bot that dies at start-up (bad RPC, no key) backs off from 10s
      // towards 15 minutes instead of restarting, and alerting, every 10s.
      exp_backoff_restart_delay: 10000,
      time: true,
    },
    {
      name: "covenza-timelock-watch",
      script: "scripts/timelock-watch.js",
      env: { WATCH_NETWORK: "sepolia" },          // the Ethereum carry rehearsal
      env_mainnet: { WATCH_NETWORK: "mainnet" },  // Ethereum mainnet carry, once deployed
      autorestart: true,
      exp_backoff_restart_delay: 10000,
      time: true,
    },
  ],
};
