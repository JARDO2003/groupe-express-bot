// index.js : connexion WhatsApp (Baileys) pour le bot Groupe Express

const http = require("http");
const qrcode = require("qrcode-terminal");
const pino = require("pino");
const { getFirestore } = require("firebase-admin/firestore");

const bot = require("./bot"); // initialise Firebase au chargement

const firestore = getFirestore();
const FUSEAU = "Africa/Abidjan";

process.on("unhandledRejection", e => console.error("Erreur non gérée :", e));

// ===============================
// SESSION WHATSAPP STOCKÉE DANS FIRESTORE (collection "baileys_auth")
// ===============================

async function utiliserAuthFirestore(b) {
  const { BufferJSON, initAuthCreds, proto } = b;
  const col = firestore.collection("baileys_auth");

  const cle = id => String(id).replace(/\//g, "__").replace(/:/g, "-");
  const ecrire = (id, data) =>
    col.doc(cle(id)).set({ v: JSON.stringify(data, BufferJSON.replacer) });
  const lire = async id => {
    const d = await col.doc(cle(id)).get();
    return d.exists ? JSON.parse(d.data().v, BufferJSON.reviver) : null;
  };

  const creds = (await lire("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async id => {
              let v = await lire(`${type}-${id}`);
              if (type === "app-state-sync-key" && v) {
                v = proto.Message.AppStateSyncKeyData.fromObject(v);
              }
              data[id] = v;
            })
          );
          return data;
        },
        set: async data => {
          const taches = [];
          for (const type in data) {
            for (const id in data[type]) {
              const v = data[type][id];
              taches.push(
                v ? ecrire(`${type}-${id}`, v) : col.doc(cle(`${type}-${id}`)).delete()
              );
            }
          }
          await Promise.all(taches);
        }
      }
    },
    saveCreds: () => ecrire("creds", creds)
  };
}

// ===============================
// ENVOI : file d'attente avec petits délais
// ===============================

let sock = null;
let pret = false;
let dernierQr = null;
let echecs = 0;
let pairingDemande = false;
const NUMERO_PAIRING = String(process.env.PAIRING_NUMBER || "").replace(/\D/g, "");

function versJid(to) {
  const s = String(to);
  return s.includes("@") ? s : `${s.replace(/\D/g, "")}@s.whatsapp.net`;
}

const pause = ms => new Promise(r => setTimeout(r, ms));

let file = Promise.resolve();
function enFile(tache) {
  const p = file.then(tache);
  file = p.catch(() => {}).then(() => pause(1500 + Math.random() * 2500));
  return p;
}

bot.setTransport({
  sendText: (to, text) =>
    enFile(async () => {
      if (!sock || !pret) throw new Error("WhatsApp non connecté");
      const jid = versJid(to);
      await sock.sendPresenceUpdate("composing", jid).catch(() => {});
      await pause(Math.min(3000, 500 + String(text).length * 15));
      await sock.sendMessage(jid, { text: String(text) });
    }),

  sendImage: (to, url, legende) =>
    enFile(async () => {
      if (!sock || !pret) throw new Error("WhatsApp non connecté");
      await sock.sendMessage(versJid(to), {
        image: { url },
        caption: String(legende || "").slice(0, 1000)
      });
    })
});

// ===============================
// FILE D'ENVOIS DE LA PAGE ADMIN
// ===============================

let ecouteFile = false;

function demarrerFile() {
  if (ecouteFile) return;
  ecouteFile = true;

  firestore
    .collection("file_envois")
    .where("statut", "==", "en_attente")
    .onSnapshot(
      snap => {
        if (!snap.empty) {
          bot.traiterFile().catch(e => console.error("File d'envois :", e.message));
        }
      },
      e => console.error("Écoute Firestore :", e.message)
    );
}

// ===============================
// RAPPEL DE 11h59 (heure d'Abidjan)
// ===============================

let dernierRappel = null;

setInterval(async () => {
  if (!pret) return;

  const maintenant = new Intl.DateTimeFormat("en-GB", {
    timeZone: FUSEAU,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date());

  const jour = new Intl.DateTimeFormat("en-CA", { timeZone: FUSEAU }).format(new Date());

  if (maintenant === "11:59" && dernierRappel !== jour) {
    dernierRappel = jour;
    try {
      console.log("Rappels :", await bot.envoyerRappels());
    } catch (e) {
      console.error("Rappels :", e.message);
    }
  }
}, 20000);

// ===============================
// CONNEXION BAILEYS
// ===============================

const VERSION_SECOURS = [2, 3000, 1043857760];

async function versionWhatsApp(b) {
  try {
    const r = await fetch("https://web.whatsapp.com/sw.js", {
      headers: {
        "sec-fetch-site": "none",
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(10000)
    });
    const m = (await r.text()).match(/\\?"client_revision\\?":\s*(\d+)/);
    if (m) return [2, 3000, Number(m[1])];
  } catch (e) {
    console.error("Version WhatsApp Web illisible :", e.message);
  }

  try {
    const { version } = await b.fetchLatestBaileysVersion();
    if (Array.isArray(version)) return version;
  } catch (e) {}

  return VERSION_SECOURS;
}

async function demarrer() {
  const baileys = await import("@whiskeysockets/baileys");
  const makeWASocket =
    baileys.makeWASocket || (baileys.default && baileys.default.default) || baileys.default;
  const { DisconnectReason } = baileys;

  const { state, saveCreds } = await utiliserAuthFirestore(baileys);
  const version = await versionWhatsApp(baileys);
  console.log("Version WhatsApp utilisée :", version.join("."));

  if (sock) {
    try { sock.ev.removeAllListeners(); sock.end(undefined); } catch (e) {}
  }

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Groupe Express", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      dernierQr = qr;

      if (NUMERO_PAIRING && !pairingDemande) {
        pairingDemande = true;
        sock
          .requestPairingCode(NUMERO_PAIRING)
          .then(c => console.log("\nCODE DE JUMELAGE :", c, "\nWhatsApp > Appareils connectés > Connecter avec le numéro de téléphone\n"))
          .catch(e => { pairingDemande = false; console.error("Code de jumelage :", e.message); });
      } else if (!NUMERO_PAIRING) {
        console.log("\nScannez ce QR (ou ouvrez /qr sur l'URL du service) :\n");
        qrcode.generate(qr, { small: true });
      }
    }

    if (connection === "open") {
      pret = true;
      echecs = 0;
      dernierQr = null;
      console.log("WhatsApp connecté ✅");
      demarrerFile();
    }

    if (connection === "close") {
      pret = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : null;

      if (code === DisconnectReason.loggedOut) {
        console.error(
          "Session déconnectée depuis le téléphone. Supprimez la collection " +
            "'baileys_auth' dans Firestore puis relancez pour rescanner le QR."
        );
        return;
      }

      echecs++;
      const delai = Math.min(3000 * echecs, 60000);

      if (code === 405) {
        console.error(
          "Erreur 405 : WhatsApp refuse la connexion. Causes probables : session corrompue " +
            "(supprimez la collection baileys_auth dans Firestore) ou adresse IP du serveur refusée."
        );
      }

      console.log("Connexion fermée (code", code, "), reconnexion dans", Math.round(delai / 1000), "s…");
      pairingDemande = false;
      setTimeout(() => demarrer().catch(e => console.error(e)), delai);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;

        const from = m.key.remoteJid || "";
        if (!/@(s\.whatsapp\.net|lid)$/.test(from)) continue;

        const texte =
          m.message.conversation ||
          (m.message.extendedTextMessage && m.message.extendedTextMessage.text) ||
          null;

        await bot.traiterMessageEntrant({
          id: m.key.id,
          from,
          type: texte ? "text" : (m.message.audioMessage ? "audio" : "autre"),
          text: { body: texte },
          pushName: m.pushName || null
        });
      } catch (e) {
        console.error("Erreur message :", e.message);
      }
    }
  });
}

// Serveur HTTP : Render en a besoin, et la page /qr affiche le QR
http
  .createServer(async (req, res) => {
    if (req.url && req.url.startsWith("/qr")) {
      if (pret) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("WhatsApp est déjà connecté ✅");
      }
      if (!dernierQr) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", Refresh: "3" });
        return res.end("QR pas encore prêt, la page se rafraîchit…");
      }
      try {
        const img = await require("qrcode").toDataURL(dernierQr, { width: 320, margin: 2 });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Refresh: "15" });
        return res.end(
          `<meta name="viewport" content="width=device-width,initial-scale=1">` +
          `<body style="font-family:sans-serif;text-align:center;padding:24px">` +
          `<h2>Scannez avec WhatsApp</h2><p>Appareils connectés › Connecter un appareil</p>` +
          `<img src="${img}" alt="QR"></body>`
        );
      } catch (e) {
        res.writeHead(500);
        return res.end("Erreur QR");
      }
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(pret ? "Groupe Express : WhatsApp connecté" : "Groupe Express : connexion en cours");
  })
  .listen(process.env.PORT || 3000);

// Évite que Render endorme le service
if (process.env.RENDER_EXTERNAL_URL) {
  setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {}), 10 * 60 * 1000);
}

demarrer().catch(e => {
  console.error("Démarrage impossible :", e);
  process.exit(1);
});