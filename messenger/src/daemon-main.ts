import { startMessengerDaemon } from "./daemon/server.ts";
import { canonicalizeCwd, resolveMessengerHome } from "./project.ts";

export async function main(): Promise<void> {
  const projectCwd = canonicalizeCwd(process.argv[3] ?? process.cwd());
  const homeDir = resolveMessengerHome(projectCwd, process.argv[2]);
  const idleGraceMs = Number(process.env.PI_MESSENGER_GRACE_MS ?? 5_000);

  const daemon = await startMessengerDaemon({
    homeDir,
    projectCwd,
    graceMs: idleGraceMs,
    onShutdown: () => {
      process.exit(0);
    },
  });

  // If no Pi session connects shortly after startup (e.g. launcher crashed), shut down cleanly.
  const orphanTimer = setTimeout(
    () => {
      if (daemon.registry.size === 0) {
        void daemon.close();
      }
    },
    Math.max(idleGraceMs, 10_000),
  );
  orphanTimer.unref();

  const shutdownSignal = () => {
    void daemon.close();
  };
  process.on("SIGINT", shutdownSignal);
  process.on("SIGTERM", shutdownSignal);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("pi-messenger daemon failed:", error);
    process.exit(1);
  });
}
