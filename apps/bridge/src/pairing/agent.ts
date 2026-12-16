import type { ServerEvent } from "@unisson/sync/protocol";
import type { CompanionFetch } from "../ytm/transport";
import { CompanionError, createCompanionTransport } from "../ytm/transport";
import type { Clock, Server } from "./unisson";
import {
  bearerClient,
  PairingError,
  pairUnisson,
  watchPlayback,
} from "./unisson";
import { createCompanionPairing } from "./ytmdesktop";

const SESSION = "unisson.token";
const COMPANION = "ytmd.token";
type Action = "restore" | "pair" | "unlink";

const failureMessage = (action: Action, error: unknown) => {
  if (action === "unlink") {
    return "Impossible de délier ce PC. Vérifie la connexion à Unisson, puis réessaie avec « Délier ».";
  }
  return error instanceof PairingError
    ? error.message
    : "Connexion impossible. Vérifie Unisson et les autorisations du serveur Companion, puis réessaie.";
};

export interface Status {
  busy: boolean;
  linked: boolean;
  message: string;
  unisson: "Non appairé" | "Appairé" | "Expiré";
  ytmd: "Introuvable" | "En attente" | "Connecté";
}

interface Options {
  appVersion: string;
  clock: Clock;
  companionFetch?: CompanionFetch;
  deviceName: string;
  open: (url: string) => Promise<void>;
  publish: (status: Status) => void;
  receive: (event: ServerEvent) => void;
  server: Server;
  store: {
    delete: (key: string) => Promise<boolean>;
    get: (key: string) => Promise<string | undefined>;
    save: () => Promise<void>;
    set: (key: string, token: string) => Promise<void>;
  };
}

const initial: Status = {
  busy: false,
  linked: false,
  message: "Appaire ce PC pour écouter avec YouTube Music.",
  unisson: "Non appairé",
  ytmd: "Introuvable",
};

export const createAgent = (options: Options) => {
  const { clock, deviceName, server, store, companionFetch } = options;
  const pairCompanion = createCompanionPairing(
    clock,
    options.appVersion,
    companionFetch
  );
  let status = initial;
  let session: AbortController | undefined;
  let device: { sessionId: string } | undefined;

  const update = (patch: Partial<Status>) => {
    status = { ...status, ...patch };
    options.publish(status);
  };

  const clear = async (expired: boolean) => {
    session?.abort();
    session = undefined;
    device = undefined;
    await store.delete(SESSION);
    await store.delete(COMPANION);
    await store.save();
    update(
      expired
        ? {
            ...initial,
            unisson: "Expiré",
            message: "Session expirée. Appaire à nouveau ce PC.",
          }
        : initial
    );
  };

  const connectCompanion = async (
    saved: string | undefined,
    interactive: boolean
  ) => {
    update({ ytmd: "En attente", message: "Connexion à YTMDesktop…" });
    if (saved) {
      try {
        await createCompanionTransport({
          token: saved,
          fetch: companionFetch,
        }).request("/state");
        return true;
      } catch (error) {
        if (!(error instanceof CompanionError && error.status === 401)) {
          throw error;
        }
        await store.delete(COMPANION);
        await store.save();
      }
    }
    if (!interactive) {
      return false;
    }
    const token = await pairCompanion((code) => {
      update({ message: `Confirme le code ${code} dans YTMDesktop.` });
    });
    await store.set(COMPANION, token);
    await store.save();
    return true;
  };

  const confirm = async <T>(request: () => Promise<T>): Promise<T> => {
    update({ message: "En attente d’enregistrement…" });
    try {
      return await request();
    } catch (cause) {
      throw new PairingError(
        "En attente d’enregistrement. Vérifie la connexion à Unisson, puis clique sur « Appairer… ».",
        { cause }
      );
    }
  };

  const preparePlayback = async (
    client: ReturnType<typeof bearerClient>,
    interactive: boolean
  ) => {
    const saved = await store.get(COMPANION);
    const register = () => client.devices.register({ name: deviceName });
    // Both keys can survive a crash before register. The account-wide link
    // might belong to another PC and cannot prove this session is registered.
    if (saved) {
      device = await confirm(register);
    }
    const { youtube } = await client.providers.status();
    update({ unisson: "Appairé" });
    if (!youtube.enabled) {
      throw new PairingError("YouTube Music est désactivé sur le serveur.");
    }
    if (!(await connectCompanion(saved, interactive))) {
      throw new PairingError("Relance l’appairage pour connecter YTMDesktop.");
    }
    update({ ytmd: "Connecté" });
    if (!saved) {
      device = await confirm(register);
    }
    if (interactive) {
      await confirm(() => client.providers.youtube.markLinked({ deviceName }));
    } else if (!youtube.linked) {
      throw new PairingError(
        "En attente d’enregistrement. Clique sur « Appairer… » pour lier YouTube Music."
      );
    }
  };

  const connect = async (action: Action) => {
    let token = await store.get(SESSION);
    if (!token && action !== "pair") {
      return;
    }
    if (!token) {
      token = await pairUnisson(server, clock, (url, code) => {
        update({ message: `Vérifie le code ${code} dans ton navigateur.` });
        return options.open(url);
      });
      await store.set(SESSION, token);
      await store.save();
    }
    session?.abort();
    const current = new AbortController();
    session = current;
    const client = bearerClient(server, token, async () => {
      if (session === current) {
        await clear(true);
      }
    });
    if (action === "unlink") {
      // On restart we have the bearer but no ID. register upserts by authenticated
      // session, so it recovers our ID even when two PCs share a name.
      device ??= await client.devices.register({ name: deviceName });
      await client.devices.revoke(device);
      await clear(false);
      return;
    }
    await preparePlayback(client, action === "pair");
    update({ linked: true, message: "Ce PC est prêt à écouter." });
    watchPlayback(client, current.signal, clock, options.receive);
  };

  const run = async (action: Action) => {
    if (status.busy || (status.linked && action !== "unlink")) {
      return;
    }
    if (status.unisson === "Expiré" && action === "pair") {
      update(initial);
    }
    update({ busy: true });
    try {
      await connect(action);
    } catch (error) {
      if (status.unisson === "Expiré") {
        return;
      }
      update({
        linked: false,
        ytmd: status.ytmd === "En attente" ? "Introuvable" : status.ytmd,
        message: failureMessage(action, error),
      });
    } finally {
      update({ busy: false });
    }
  };

  return { run, publish: () => options.publish(status) };
};
