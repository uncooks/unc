/**
 * Records the source files that went into the build that has just finished.
 *
 * Run by the Playwright webServer command between `next build` and starting the
 * server. The manifest is what lets the run notice a build input that has since
 * been DELETED — an mtime sweep can only see files that still exist, so a
 * removed route or component would otherwise leave a stale server looking fresh.
 */
import { writeBuildManifest } from "./server-identity";

writeBuildManifest();
