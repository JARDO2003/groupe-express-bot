// index.js : connexion WhatsApp (Baileys) pour le bot Groupe Express
// Ce fichier remplace le webhook Meta. Votre logique reste dans bot.js.

const http = require("http");
const qrcode = require("qrcode-terminal");
const QRCode = require("qrcode");
const pino = require("pino");
const { getFirestore } = require("firebase-admin/firestore");

// Port ouvert immédiatement (Render le exige) ; la vraie page est branchée plus bas
let gestionnaire = (req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Groupe Express : démarrage en cours…");
};
http.createServer((req, res) => gestionnaire(req, res)).listen(process.env.PORT || 3000, () =>
  console.log("Serveur HTTP prêt sur le port", process.env.PORT || 3000)
);

console.log("Chargement de bot.js et de Firebase…");
const bot = require("./bot");
console.log("bot.js chargé");

const firestore = getFirestore();
const FUSEAU = "Africa/Abidjan";

(async () => {
  try {
    const { getApps } = require("firebase-admin/app");
    const app = getApps()[0];
    const projet = (app && app.options && app.options.credential && app.options.credential.projectId) || "inconnu";
    console.log("Projet Firebase utilisé :", projet);
    const t = await Promise.race([
      firestore.collection("plats").limit(1).get(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("délai dépassé (10 s)")), 10000))
    ]);
    console.log("Firestore OK (plats trouvés :", t.size + ")");
  } catch (e) {
    console.error("Firestore ERREUR :", e.message);
  }
})();

process.on("unhandledRejection", e => console.error("Erreur non gérée :", e));

// ===============================
// SESSION WHATSAPP STOCKÉE DANS FIRESTORE
// (collection "baileys_auth" : la session survit aux redémarrages de Render)
// ===============================

async function utiliserAuthFirestore(b) {
  const { BufferJSON, initAuthCreds, proto } = b;
  const col = firestore.collection("baileys_auth");

  const cle = id => String(id).replace(/\//g, "__").replace(/:/g, "-");
  const cache = new Map();
  const attente = new Map();
  let minuteur = null;
  let envoiEnCours = false;

  const lire = async id => {
    if (!cache.has(id)) {
      const d = await col.doc(cle(id)).get();
      cache.set(id, d.exists ? d.data().v : null);
    }
    const brut = cache.get(id);
    return brut === null ? null : JSON.parse(brut, BufferJSON.reviver);
  };

  async function vider() {
    if (envoiEnCours || attente.size === 0) return;
    envoiEnCours = true;
    const lot = [...attente.entries()];
    try {
      for (let i = 0; i < lot.length; i += 400) {
        const tranche = lot.slice(i, i + 400);
        const ecriture = firestore.batch();
        for (const [id, v] of tranche) {
          const ref = col.doc(cle(id));
          if (v === null) ecriture.delete(ref);
          else ecriture.set(ref, { v });
        }
        await ecriture.commit();
        for (const [id, v] of tranche) if (attente.get(id) === v) attente.delete(id);
      }
    } catch (e) {
      console.error("Session non enregistrée (nouvel essai plus tard) :", e.message);
    } finally {
      envoiEnCours = false;
    }
  }

  function planifier(delai) {
    if (minuteur) return;
    minuteur = setTimeout(async () => {
      minuteur = null;
      await vider();
      if (attente.size) planifier(60000);
    }, delai || 15000);
  }

  function mettre(id, valeur) {
    const brut = valeur === null ? null : JSON.stringify(valeur, BufferJSON.replacer);
    if (cache.has(id) && cache.get(id) === brut) return;
    cache.set(id, brut);
    attente.set(id, brut);
    planifier();
  }

  process.once("SIGTERM", async () => {
    clearTimeout(minuteur);
    await Promise.race([vider(), new Promise(r => setTimeout(r, 8000))]);
    process.exit(0);
  });

  const creds = (await lire("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async id => {
              let v = await lire(type + "-" + id);
              if (type === "app-state-sync-key" && v) {
                v = proto.Message.AppStateSyncKeyData.fromObject(v);
              }
              data[id] = v;
            })
          );
          return data;
        },
        set: async data => {
          for (const type in data) {
            for (const id in data[type]) {
              mettre(type + "-" + id, data[type][id] || null);
            }
          }
        }
      }
    },
    saveCreds: async () => mettre("creds", creds)
  };
}

// ===============================
// ENVOI : file d'attente avec petits délais (limite le risque de bannissement)
// ===============================

let sock = null;
let pret = false;
let dernierQR = null;
let dernierEtatOk = Date.now();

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
  isReady: () => pret,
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
// FILE D'ENVOIS DE LA PAGE ADMIN (Firestore -> WhatsApp)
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

async function demarrer() {
  const baileys = await import("@whiskeysockets/baileys");
  const makeWASocket =
    baileys.makeWASocket || (baileys.default && baileys.default.default) || baileys.default;
  const { DisconnectReason, fetchLatestBaileysVersion } = baileys;

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (e) {}
  }

  const { state, saveCreds } = await utiliserAuthFirestore(baileys);
  const { version } = await fetchLatestBaileysVersion();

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
      dernierQR = qr;
      console.log("QR prêt : ouvrez /qr dans votre navigateur");
      console.log("\nScannez ce QR avec WhatsApp > Appareils connectés :\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      pret = true;
      dernierEtatOk = Date.now();
      dernierQR = null;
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

      if (code === DisconnectReason.connectionReplaced) {
        console.error(
          "Session ouverte ailleurs (un autre serveur utilise la même session). " +
            "Arrêtez l'autre instance."
        );
        return;
      }

      console.log("Connexion fermée (code", code, "), reconnexion dans 3 s…");
      setTimeout(() => demarrer().catch(e => console.error(e)), 3000);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;

        const from = m.key.remoteJid || "";
        // On ignore les groupes, les statuts et les diffusions
        if (!/@(s\.whatsapp\.net|lid)$/.test(from)) continue;

        const texte =
          m.message.conversation ||
          (m.message.extendedTextMessage && m.message.extendedTextMessage.text) ||
          null;

        await bot.traiterMessageEntrant({
          id: m.key.id,
          from,
          type: texte ? "text" : "autre",
          text: { body: texte }
        });
      } catch (e) {
        console.error("Erreur message :", e.message);
      }
    }
  });
}

// Petit serveur HTTP : Render en a besoin, et un service de ping peut le réveiller
gestionnaire = (async (req, res) => {
    if (req.url.split("?")[0] === "/qr") {
      if (!dernierQR) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(
          pret
            ? "<h3>WhatsApp déjà connecté ✅</h3>"
            : '<meta http-equiv="refresh" content="5"><h3>Pas de QR pour le moment, la page se rafraîchit…</h3>'
        );
      }
      const img = await QRCode.toDataURL(dernierQR, { width: 320 });
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(
        '<meta http-equiv="refresh" content="15"><h3>Scannez avec WhatsApp > Appareils connectés</h3><img src="' + img + '">'
      );
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(pret ? "Groupe Express : WhatsApp connecté" : "Groupe Express : connexion en cours");
  });

// ===============================
// ANTI-VEILLE ET REDÉMARRAGE AUTOMATIQUE
// ===============================

// Render fournit RENDER_EXTERNAL_URL : le service s'appelle lui-même
// toutes les 4 minutes pour ne pas être mis en veille (plan gratuit : 15 min).
const URL_PUBLIQUE = process.env.RENDER_EXTERNAL_URL;
if (URL_PUBLIQUE) {
  setInterval(() => {
    fetch(URL_PUBLIQUE).catch(e => console.error("Ping :", e.message));
  }, 4 * 60 * 1000);
}

// Si WhatsApp reste déconnecté plus de 5 minutes (hors attente de QR),
// on quitte : Render relance le service, qui reprend la session dans Firestore.
setInterval(() => {
  if (pret) {
    dernierEtatOk = Date.now();
    return;
  }
  if (dernierQR) return; // en attente d'un scan, on ne coupe pas
  if (Date.now() - dernierEtatOk > 5 * 60 * 1000) {
    console.error("WhatsApp déconnecté depuis plus de 5 min : redémarrage.");
    process.exit(1);
  }
}, 60 * 1000);

demarrer().catch(e => {
  console.error("Démarrage impossible :", e);
  process.exit(1);
});