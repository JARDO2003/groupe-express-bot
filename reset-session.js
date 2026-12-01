// Efface la session WhatsApp enregistrée dans Firestore (collection "baileys_auth").
const fs = require("fs");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp({
  credential: cert(JSON.parse(fs.readFileSync("./firebase-service-account.json", "utf8")))
});

(async () => {
  const db = getFirestore();
  let total = 0;

  for (;;) {
    const snap = await db.collection("baileys_auth").limit(300).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
  }

  console.log(`Session effacée (${total} documents supprimés).`);
  process.exit(0);
})().catch(e => {
  console.error("Erreur :", e.message);
  process.exit(1);
});
