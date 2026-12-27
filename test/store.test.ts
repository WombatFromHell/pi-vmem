import assert from "node:assert/strict";
import { formatCodemodeProvenance } from "../src/core/store.ts";

describe("formatCodemodeProvenance", () => {
  it("describes what a codemode script ran, and stays quiet when there is nothing to say", () => {
    assert.equal(formatCodemodeProvenance(undefined), undefined);
    assert.equal(formatCodemodeProvenance({}), undefined);
    assert.equal(formatCodemodeProvenance({ calls: [] }), undefined);
    assert.equal(formatCodemodeProvenance({ calls: [{}, { name: "" }] }), undefined);
    assert.equal(formatCodemodeProvenance({ calls: [{ name: "read" }] }), "via read");
    assert.equal(
      formatCodemodeProvenance({ calls: [{ name: "bash" }, { name: "bash" }, { name: "read" }] }),
      "via bash×2, read",
    );
    const many = ["a", "b", "c", "d", "e"].map((name) => ({ name }));
    assert.equal(formatCodemodeProvenance({ calls: many }), "via a, b, c, d, +1 more");
  });
});

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { sliceTextLines, VirtualContextStore } from "../src/core/store.ts";

describe("VirtualContextStore security, immutability, and bounds", () => {
  it("enforces 0o700 directory modes, 0o600 file modes, and write-once immutability by default", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-store-perms-"));
    try {
      const storageRoot = path.join(tempDir, "vmem");
      const store = new VirtualContextStore(storageRoot, "perm-session");
      const written = store.writeRef("obs_001", "line 1\nline 2");

      if (process.platform !== "win32") {
        assert.equal(statSync(storageRoot).mode & 0o777, 0o700);
        assert.equal(statSync(store.sessionDir).mode & 0o777, 0o700);
        assert.equal(statSync(store.refsDir).mode & 0o777, 0o700);
        assert.equal(statSync(written.filePath).mode & 0o777, 0o600);
      }

      // Default writeRef refuses to silently overwrite an existing archived ref.
      assert.throws(() => store.writeRef("obs_001", "corrupted overwrite"), /already exists/);
      assert.equal(store.readRef("obs_001").text, "line 1\nline 2");

      // Explicit allowOverwrite still works when intentionally requested.
      store.writeRef("obs_001", "updated", { allowOverwrite: true });
      assert.equal(store.readRef("obs_001").text, "updated");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks symlink traversal on storageRoot, sessionDir, refsDir, and ref target files", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-store-symlink-"));
    try {
      const outsideDir = path.join(tempDir, "outside");
      mkdirSync(outsideDir, { recursive: true });
      const secretFile = path.join(outsideDir, "secret.txt");
      writeFileSync(secretFile, "TOP_SECRET_VALUE", "utf8");

      // 1. Symlinked refsDir pointing outside the store
      const root1 = path.join(tempDir, "store1");
      const store1 = new VirtualContextStore(root1, "s1");
      mkdirSync(store1.sessionDir, { recursive: true });
      symlinkSync(outsideDir, store1.refsDir);

      assert.throws(() => store1.writeRef("obs_001", "attacker"), /Unsafe storage directory/);
      const read1 = store1.readRef("obs_001");
      assert.equal(read1.found, false);
      assert.match(read1.error ?? "", /Unsafe storage directory/);

      // 2. Symlinked ref target file pointing to outside secret
      const root2 = path.join(tempDir, "store2");
      const store2 = new VirtualContextStore(root2, "s2");
      mkdirSync(store2.refsDir, { recursive: true });
      symlinkSync(secretFile, path.join(store2.refsDir, "obs_001.txt"));

      const read2 = store2.readRef("obs_001");
      assert.equal(read2.found, false);
      assert.doesNotMatch(read2.text, /TOP_SECRET_VALUE/);
      assert.match(read2.error ?? "", /symlink/i);

      assert.throws(
        () => store2.writeRef("obs_001", "overwrite", { allowOverwrite: true }),
        /symlink/i,
      );
      assert.equal(readFileSync(secretFile, "utf8"), "TOP_SECRET_VALUE");

      // 3. Symlinked storageRoot itself
      const root3 = path.join(tempDir, "store3-link");
      symlinkSync(outsideDir, root3);
      const store3 = new VirtualContextStore(root3, "s3");
      assert.throws(() => store3.writeRef("obs_001", "nope"), /Unsafe storage directory/);

      // 4. Symlinked parent `.pi` directory inside workspace
      const workspace4 = path.join(tempDir, "ws4");
      mkdirSync(workspace4, { recursive: true });
      symlinkSync(outsideDir, path.join(workspace4, ".pi"));
      const store4 = new VirtualContextStore(path.join(workspace4, ".pi", "vmem"), "s4");
      assert.throws(() => store4.writeRef("obs_001", "nope"), /Unsafe storage directory/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("scans disk for highest existing ref sequence via getMaxRefSeq", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-store-seq-"));
    try {
      const store = new VirtualContextStore(tempDir, "seq-session");
      assert.equal(store.getMaxRefSeq(), 0);

      store.writeRef("obs_002", "two");
      store.writeRef("obs_015", "fifteen");
      writeFileSync(path.join(store.refsDir, "unrelated.txt"), "ignore me", "utf8");

      assert.equal(store.getMaxRefSeq(), 15);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps sliceTextLines by maxBytes on multi-line and single-line payloads safely", () => {
    const multiLine = Array.from({ length: 20 }, (_, i) => `line ${i + 1}: ${"a".repeat(40)}`).join(
      "\n",
    );
    const capped = sliceTextLines(multiLine, undefined, undefined, 200);
    assert.equal(capped.found, true);
    assert.equal(capped.truncated, true);
    assert.equal(capped.startLine, 1);
    assert.ok(capped.endLine < 20);
    assert.equal(capped.nextStartLine, capped.endLine + 1);
    assert.ok(Buffer.byteLength(capped.text, "utf8") <= 200);

    // Follow-up slice continues cleanly from nextStartLine.
    const next = sliceTextLines(multiLine, capped.nextStartLine, undefined, 200);
    assert.equal(next.startLine, capped.nextStartLine);
    assert.match(next.text, new RegExp(`^line ${capped.nextStartLine}:`));

    // Single giant line with multi-byte emoji does not split surrogate pairs.
    const singleHuge = "🚀".repeat(100); // 400 UTF-8 bytes
    const cappedSingle = sliceTextLines(singleHuge, 1, 1, 25);
    assert.equal(cappedSingle.truncated, true);
    assert.equal(cappedSingle.endLine, 1);
    assert.equal(cappedSingle.nextStartLine, undefined);
    assert.ok(Buffer.byteLength(cappedSingle.text, "utf8") <= 25);
    assert.equal(cappedSingle.text, "🚀".repeat(6));
  });

  it("prunes expired sessions while preserving active, recent, and symlinked entries", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "pi-vmem-store-prune-"));
    try {
      const storageRoot = path.join(tempDir, "vmem");
      const outsideDir = path.join(tempDir, "outside-keep");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(path.join(outsideDir, "keep.txt"), "keep", "utf8");

      const oldStore = new VirtualContextStore(storageRoot, "old-session");
      oldStore.writeRef("obs_001", "old data");

      const activeStore = new VirtualContextStore(storageRoot, "active-session");
      activeStore.writeRef("obs_001", "active data");

      const recentStore = new VirtualContextStore(storageRoot, "recent-session");
      recentStore.writeRef("obs_001", "recent data");

      // Plant a symlink inside storageRoot pointing to outsideDir.
      symlinkSync(outsideDir, path.join(storageRoot, "evil-link"));

      // Backdate old-session and active-session to 10 days ago.
      const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
      for (const s of [oldStore, activeStore]) {
        utimesSync(s.refsDir, tenDaysAgo, tenDaysAgo);
        utimesSync(s.sessionDir, tenDaysAgo, tenDaysAgo);
      }

      const removed = VirtualContextStore.pruneExpiredSessions(
        storageRoot,
        7 * 86_400_000,
        "active-session",
      );
      assert.equal(removed, 1);

      // old-session removed; active-session, recent-session, and outsideDir intact.
      assert.equal(oldStore.readRef("obs_001").found, false);
      assert.equal(activeStore.readRef("obs_001").found, true);
      assert.equal(recentStore.readRef("obs_001").found, true);
      assert.equal(readFileSync(path.join(outsideDir, "keep.txt"), "utf8"), "keep");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
