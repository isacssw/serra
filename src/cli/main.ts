// The `serra` command's entry point (docs/cli.md): `node src/cli/main.ts <command>`. The Mac app bundles it as
// app/out/cli/serra.mjs; on Linux `scripts/install.sh` writes a `serra` that runs it.
import { main } from './serra.ts';

await main();
