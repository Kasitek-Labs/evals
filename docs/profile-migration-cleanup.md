# Legacy tool profile cleanup procedure

> Companion to AGT-16 (inventory), AGT-17 (verified switching), and AGT-18
> (resolve-only deploy). Deploy and preflight no longer create tools on the
> destination server or resolve legacy vault credentials.

## Procedure

1. **Inventory (dry run, no writes, no credential decryption)**

   ```bash
   evals profile inventory <profileId> --connection <id> --out inventory.json
   ```

   Entries are classified `matched`, `missing`, `incompatible`, or
   `ambiguous` with safe fingerprints (schema/origin digests only — never
   credential values).

2. **Destination setup (Agents admin)**

   Create or correct the destination tools on the target Agents server
   (matching name, kind, input schema, origin, and credential binding),
   using Agents-side connection management. Legacy vault credentials are
   never copied to the destination by Evals.

3. **Switch (admin-directed, all-or-nothing)**

   ```bash
   evals profile switch <profileId> --connection <id> \
     --map <toolConfigId>=<destinationToolId> [--map ...]
   ```

   Every mapping is verified against the destination before anything is
   written. Re-running the same switch is idempotent. Unmapped tools keep
   their previous state.

4. **Verify**

   ```bash
   evals profile apply <profileId> --connection <id> --preflight-only
   evals profile apply <profileId> --connection <id>
   ```

   Preflight performs no mutations. Deploy resolves only the bound
   destination tool ids; it does not call `createTool` and does not decrypt
   legacy vault credentials. Unbound tools fail closed with an actionable
   `profile switch` instruction.

5. **Rollback window**

   ```bash
   evals profile rollback <profileId> [--tool <toolConfigId>]
   ```

   Rollback restores prior destination references only while the profile is
   still at the switched revision; newer edits block rollback instead of
   being overwritten.

6. **Retire legacy vault entries (manual, after verification)**

   Once every profile deploys through bindings in the new environment,
   delete the legacy vault tool configs from Settings (tool config delete)
   or leave them archived read-only. Deletion is separate from migration:
   bundles exported before deletion contain destination references and
   fingerprints only, never credential values, and importing them into a
   second environment requires rebinding (`profile inventory` shows
   `missing` until destination tools exist and `profile switch` rebinds).

## Irreversible boundary

Deleting a vault tool config (or its encrypted credentials) cannot be undone
by rollback: bindings revert to references, but the legacy credential
material itself is gone. Complete destination setup and a successful deploy
before deleting vault entries.
