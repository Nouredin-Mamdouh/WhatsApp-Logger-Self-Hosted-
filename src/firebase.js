const admin = require('firebase-admin');

// --- FIREBASE SETUP ---
let serviceAccount;
try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    } else {
        serviceAccount = require('../serviceAccountKey.json');
    }

    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
    console.log("System: Firebase Admin initialized successfully.");
} catch (error) {
    console.error("System Error: Failed to initialize Firebase. Make sure FIREBASE_SERVICE_ACCOUNT env var is set.");
    process.exit(1);
}

const db = admin.firestore();
// An undefined field would make a whole batch fail; drop such fields instead
db.settings({ ignoreUndefinedProperties: true });

// --- MULTI-ACCOUNT NAMESPACING ---------------------------------------------
// One codebase can run as several independent loggers (e.g. a 2nd WhatsApp
// number) in the SAME Firebase project. Set SOURCE_ID per Render service and
// every top-level collection is prefixed, so the accounts never mix.
// SOURCE_ID unset => no prefix => identical to the original single account.
const SOURCE_ID = (process.env.SOURCE_ID || '').trim().replace(/[^a-zA-Z0-9]/g, '');
function colName(name) { return SOURCE_ID ? `${SOURCE_ID}_${name}` : name; }
function col(name) { return db.collection(colName(name)); }

module.exports = { admin, db, col, colName, SOURCE_ID };
