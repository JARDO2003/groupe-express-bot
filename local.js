// Lance le bot sur votre PC avec le fichier firebase-service-account.json
// (sert à faire le jumelage WhatsApp depuis une adresse IP "maison" ; la session est
// enregistrée dans Firestore et Render la réutilise ensuite).
const fs = require("fs");

process.env.FIREBASE_SERVICE_ACCOUNT = fs.readFileSync("./firebase-service-account.json", "utf8");
process.env.FIREBASE_DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL || "https://data-com-a94a8-default-rtdb.firebaseio.com";

require("./index.js");
