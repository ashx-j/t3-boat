import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const BOAT_CATALOG_APP = "apps/web";

/** Every catalog of the apps as its app and its GT config. The web app has one more, for Boat. */
export const catalogsOf = (apps: Iterable<string>) =>
  [...new Set(apps)].flatMap((app) => [
    { app, config: "gt.config.json" },
    ...(app === BOAT_CATALOG_APP ? [{ app, config: "gt.boat.config.json" }] : []),
  ]);

/** The mobile catalogs leave out Boat's texts, so a mobile screen that uses one would stay English. */
export const mobileLacksBoatTexts = Effect.fn("mobileLacksBoatTexts")(function* (root: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const uses = yield* spawner
    .spawn(
      ChildProcess.make(
        "git",
        [
          "grep",
          "--untracked",
          "-lE",
          "client-runtime/(boat/|state/boat\\b)|\\bMachineSleeping\\b",
          "--",
          "apps/mobile/src",
          "apps/mobile-nitro/src",
        ],
        { cwd: root },
      ),
    )
    .pipe(
      Effect.flatMap(({ stdout }) => Stream.mkString(Stream.decodeText(stdout))),
      Effect.scoped,
    );
  if (uses === "") return false;
  yield* Console.error(
    `apps/mobile: these files use Boat code, but apps/mobile/gt.config.json leaves out Boat's texts.\n${uses}` +
      "Remove its lines for Boat and this check, run `vp run i18n:generate` in apps/mobile and translate the new keys.",
  );
  return true;
});
