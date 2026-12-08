import fs from "fs";
import path from "path";
import * as admin from "firebase-admin";

const SERVICE_ACCOUNT_PATH = path.join(process.cwd(), "service-account.json");

function hasServiceAccountFile(): boolean {
  try {
    return fs.existsSync(SERVICE_ACCOUNT_PATH);
  } catch {
    return false;
  }
}

function isRunningOnGoogleCloud(): boolean {
  return Boolean(
    process.env.K_SERVICE ||
      process.env.FIREBASE_CONFIG ||
      process.env.FIREBASE_APP_HOSTING ||
      process.env.GOOGLE_CLOUD_PROJECT
  );
}

export function isFirebaseAdminConfigured(): boolean {
  if (hasServiceAccountFile()) {
    return true;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (
    projectId &&
    clientEmail &&
    privateKey &&
    !privateKey.includes("SUA_CHAVE_PRIVADA_AQUI") &&
    privateKey.includes("BEGIN PRIVATE KEY")
  ) {
    return true;
  }

  return isRunningOnGoogleCloud();
}

function getFirebaseAdminApp(): admin.app.App | null {
  if (!isFirebaseAdminConfigured()) {
    return null;
  }

  if (admin.apps.length > 0 && admin.apps[0]) {
    return admin.apps[0];
  }

  try {
    if (hasServiceAccountFile()) {
      const rawJson = fs.readFileSync(SERVICE_ACCOUNT_PATH, "utf-8");
      const serviceAccount = JSON.parse(rawJson) as admin.ServiceAccount;
      return admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
    }

    const projectId =
      process.env.FIREBASE_PROJECT_ID ||
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
      process.env.GOOGLE_CLOUD_PROJECT;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");

    if (
      projectId &&
      clientEmail &&
      privateKey &&
      privateKey.includes("BEGIN PRIVATE KEY")
    ) {
      return admin.initializeApp({
        credential: admin.credential.cert({
          projectId,
          clientEmail,
          privateKey,
        }),
      });
    }

    // Application Default Credentials (Cloud Run / Firebase App Hosting)
    return admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: projectId || undefined,
    });
  } catch (error) {
    console.error("[FirebaseAdmin] Falha ao inicializar SDK Admin:", error);
    return null;
  }
}

export function getAdminDb(): admin.firestore.Firestore | null {
  const app = getFirebaseAdminApp();
  if (!app) {
    return null;
  }
  return app.firestore();
}

export function getAdminAuth(): admin.auth.Auth | null {
  const app = getFirebaseAdminApp();
  if (!app) {
    return null;
  }
  return app.auth();
}
