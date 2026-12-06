// 1. Set PHONE (country code, digits only).  2. Click Install, then Start.
// 3. Enter the pairing code from the Console in WhatsApp > Linked devices.
const PHONE = "2348012345678";
const PREFIX = "!";
const commands = {
  hello: "Hi there!",
  price: "Our price is ₦5,000",
};

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require("@whiskeysockets/baileys");
const pino = require("pino");

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState("./session");
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: Browsers.ubuntu("Chrome"),
  });

  sock.ev.on("creds.update", saveCreds);

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PHONE);
        console.log("PAIRING CODE: " + code.match(/.{1,4}/g).join("-"));
        console.log("Enter it in WhatsApp > Linked devices > Link with phone number");
      } catch (e) {
        console.log("Pairing failed: " + e.message);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") console.log("Bot connected");
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        console.log("Logged out. Delete the session folder in Files and start again.");
        process.exit(0);
      }
      setTimeout(start, 3000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const m of messages) {
      if (!m.message || m.key.fromMe || m.key.remoteJid === "status@broadcast") continue;
      const text = m.message.conversation || m.message.extendedTextMessage?.text || "";
      if (!text.startsWith(PREFIX)) continue;
      const cmd = text.slice(PREFIX.length).trim().split(/\s+/)[0].toLowerCase();
      const reply = commands[cmd] ?? (cmd === "ping" ? "pong" : undefined);
      if (reply) await sock.sendMessage(m.key.remoteJid, { text: reply }, { quoted: m });
    }
  });
}

start();
