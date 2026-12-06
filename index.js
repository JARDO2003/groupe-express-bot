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

async function viderCollectionSession() {
  let total = 0;
  for (;;) {
    const snap = await firestore.collection("baileys_auth").limit(300).get();
    if (snap.empty) break;
    const lot = firestore.batch();
    snap.docs.forEach(d => lot.delete(d.ref));
    await lot.commit();
    total += snap.size;
  }
  return total;
}

async function utiliserAuthFirestore(b) {
  const { BufferJSON, initAuthCreds, proto } = b;
  const col = firestore.collection("baileys_auth");

  const cle = id => String(id).replace(/\//g, "__").replace(/:/g, "-");

  const cache = new Map();     // id -> valeur (null = absente)
  const enAttente = new Map(); // id -> valeur à écrire (null = supprimer)
  let bloque = false; // vrai pendant la réinitialisation : plus aucune écriture de session
  const derniers = new Map();  // id -> dernière valeur écrite (texte) : une valeur identique n'est pas réécrite
  let minuteur = null;

  const lireBase = async id => {
    const d = await col.doc(cle(id)).get();
    if (d.exists) derniers.set(id, d.data().v);
    return d.exists ? JSON.parse(d.data().v, BufferJSON.reviver) : null;
  };

  const lire = async id => {
    if (cache.has(id)) return cache.get(id);
    const v = await lireBase(id);
    cache.set(id, v);
    return v;
  };

  // Écrit les clés par lots (une seule écriture par clé, la dernière valeur)
  async function vider() {
    if (bloque) return;
    if (minuteur) { clearTimeout(minuteur); minuteur = null; }
    const lot = [...enAttente.entries()];
    enAttente.clear();

    for (let i = 0; i < lot.length; i += 400) {
      const morceau = lot.slice(i, i + 400);
      const batch = firestore.batch();

      morceau.forEach(([id, v]) => {
        const ref = col.doc(cle(id));
        if (v === null) batch.delete(ref);
        else batch.set(ref, { v: JSON.stringify(v, BufferJSON.replacer) });
      });

      try {
        await batch.commit();
      } catch (e) {
        console.error("Session non enregistrée :", e.message);
        morceau.forEach(([id, v]) => { if (!enAttente.has(id)) enAttente.set(id, v); });
        if (!minuteur) minuteur = setTimeout(vider, 30000);
      }
    }
  }

  function planifier(id, v) {
    if (bloque) return;
    const brut = v === null ? null : JSON.stringify(v, BufferJSON.replacer);
    if (derniers.has(id) && derniers.get(id) === brut) {
      cache.set(id, v);
      return; // rien n'a changé : aucune écriture
    }
    derniers.set(id, brut);
    cache.set(id, v);
    enAttente.set(id, v);
    if (!minuteur) minuteur = setTimeout(vider, 10000);
  }

  // Render envoie SIGTERM à chaque déploiement, Ctrl+C envoie SIGINT : on écrit avant de quitter
  const sortir = async () => {
    try { await vider(); } finally { process.exit(0); }
  };
  process.once("SIGTERM", sortir);
  process.once("SIGINT", sortir);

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
          for (const type in data) {
            for (const id in data[type]) {
              planifier(`${type}-${id}`, data[type][id] || null);
            }
          }
        }
      }
    },
    saveCreds: async () => planifier("creds", creds),
    vider,
    effacer: async () => {
      bloque = true;
      if (minuteur) { clearTimeout(minuteur); minuteur = null; }
      enAttente.clear();
      cache.clear();
      derniers.clear();
      return viderCollectionSession();
    }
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

let magasinSession = null; // créé une seule fois, partagé par toutes les reconnexions

// ===============================
// VERSION WHATSAPP : plusieurs sources ; après une erreur 405, la source suivante est essayée
// ===============================

const VERSION_SECOURS = [2, 3000, 1056665813];
let versionsPossibles = null;
let indiceVersion = 0;
let versionActuelle = null;
let versionEnregistree = false;
let echecsConnexion = 0;

function lireVersion(txt) {
  const m = String(txt || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

async function listeVersions(b) {
  const liste = [];
  const ajouter = (v, source) => {
    if (v && !liste.some(x => x.v.join(".") === v.join("."))) liste.push({ v, source });
  };

  try {
    const d = await firestore.collection("config").doc("waVersion").get();
    if (d.exists && Date.now() - (d.data().maj || 0) < 2 * 24 * 3600 * 1000) {
      ajouter(lireVersion(d.data().version), "dernière version acceptée");
    }
  } catch (e) {}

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
    if (m) ajouter([2, 3000, Number(m[1])], "WhatsApp Web");
    else console.error("WhatsApp Web n'a pas donné la version (HTTP " + r.status + ")");
  } catch (e) {
    console.error("Version WhatsApp Web illisible :", e.message);
  }

  try {
    const r = await fetch("https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json", {
      signal: AbortSignal.timeout(10000)
    });
    const j = await r.json();
    ajouter(lireVersion(j.currentVersion), "liste wa-version");
  } catch (e) {}

  if (process.env.WA_VERSION) ajouter(lireVersion(process.env.WA_VERSION), "variable WA_VERSION");

  try {
    const { version } = await b.fetchLatestBaileysVersion();
    if (Array.isArray(version)) ajouter(version, "dépôt Baileys");
  } catch (e) {}

  ajouter(VERSION_SECOURS, "valeur de secours");

  return liste;
}

function versionAcceptee() {
  echecsConnexion = 0;
  if (versionEnregistree || !versionActuelle) return;
  versionEnregistree = true;
  firestore
    .collection("config")
    .doc("waVersion")
    .set({ version: versionActuelle.v.join("."), maj: Date.now() })
    .catch(() => {});
}

async function demarrer() {
  const baileys = await import("@whiskeysockets/baileys");
  const makeWASocket =
    baileys.makeWASocket || (baileys.default && baileys.default.default) || baileys.default;
  const { DisconnectReason } = baileys;

  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (e) {}
  }

  if (!magasinSession) magasinSession = await utiliserAuthFirestore(baileys);
  const { state, saveCreds } = magasinSession;
  if (!versionsPossibles || indiceVersion >= versionsPossibles.length) {
    versionsPossibles = await listeVersions(baileys);
    indiceVersion = 0;
  }
  const choix = versionsPossibles[indiceVersion];
  const version = choix.v;
  versionActuelle = choix;
  console.log("Version WhatsApp utilisée :", version.join("."), "(" + choix.source + ")");

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: process.env.LOG_LEVEL || "error" }),
    browser: ["Groupe Express", "Chrome", "1.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: jid => /@(g\.us|broadcast|newsletter)$/.test(jid || "")
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      dernierQR = qr;
      versionAcceptee();
      console.log("QR prêt : ouvrez /qr dans votre navigateur");
      console.log("\nScannez ce QR avec WhatsApp > Appareils connectés :\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      pret = true;
      dernierEtatOk = Date.now();
      versionAcceptee();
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

      echecsConnexion++;
      let delai = Math.min(3000 * echecsConnexion, 60000);

      if (code === 405) {
        indiceVersion++;
        delai = indiceVersion >= (versionsPossibles ? versionsPossibles.length : 0) ? 60000 : 3000;
        console.error("Erreur 405 : version refusée par WhatsApp, essai de la source suivante dans " + delai / 1000 + " s.");
      } else {
        console.log("Connexion fermée (code", code, "), reconnexion dans", Math.round(delai / 1000), "s…",
          lastDisconnect && lastDisconnect.error ? "| raison : " + String(lastDisconnect.error.message).slice(0, 150) : "");
      }

      setTimeout(() => demarrer().catch(e => console.error(e)), delai);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const m of messages) {
      console.log(
        "Événement WhatsApp :", type, "de", m.key && m.key.remoteJid,
        m.key && m.key.fromMe ? "(envoyé par moi)" : "",
        m.message ? Object.keys(m.message)[0] : "SANS CONTENU (déchiffrement impossible)"
      );
    }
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
    if (req.url.split("?")[0] === "/reinitialiser") {
      const attendue = process.env.RESET_KEY;
      let fournie = null;
      try { fournie = new URL(req.url, "http://localhost").searchParams.get("cle"); } catch (e) {}

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });

      if (!attendue || fournie !== attendue) {
        return res.end("<h3>Accès refusé</h3>");
      }

      try {
        const n = await Promise.race([
          magasinSession ? magasinSession.effacer() : viderCollectionSession(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("délai dépassé")), 25000))
        ]);
        console.log("Réinitialisation demandée : " + n + " documents de session supprimés. Redémarrage.");
        res.end("<h3>Session effacée ✅ (" + n + " documents)</h3><p>Le service redémarre. Ouvrez /qr dans une minute.</p>");
      } catch (e) {
        console.error("Réinitialisation impossible :", e.message);
        return res.end("<h3>Erreur : " + String(e.message).replace(/</g, "") + "</h3>");
      }

      try {
        if (sock) await Promise.race([sock.logout(), new Promise(r => setTimeout(r, 5000))]);
      } catch (e) {}
      setTimeout(() => process.exit(1), 1000);
      return;
    }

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
    Promise.resolve(magasinSession && magasinSession.vider())
      .catch(() => {})
      .finally(() => process.exit(1));
    return;
  }
}, 60 * 1000);

demarrer().catch(e => {
  console.error("Démarrage impossible :", e);
  process.exit(1);
});