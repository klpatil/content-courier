# Local Transfer — Phase 0 spike findings

Companion to [LOCAL-TRANSFER.md](LOCAL-TRANSFER.md) §3. Raw results from probing a real local
SitecoreAI container.

**Test machine:** Windows 11 Enterprise 10.0.26200, Node v24.22.2, local CM at
`https://xmcloudcm.localhost` (Traefik, mkcert certificate). Base image tag: _TBD (docker needs an
elevated shell to read it)_.

| # | Question | Result | Evidence |
| --- | --- | --- | --- |
| U1 | Content Transfer API on local CM? | **Yes (routes present)** | Unauthenticated `GET/PUT/POST …/content/transfer/v1/transfers/{guid}/…` → `403` with an empty body. An unknown route under the same prefix → `302` to `/sitecore/service/notfound.aspx`. So the route table includes the API and access is gated by auth. |
| U2 | Can local decrypt cloud content chunks? | **Moot for default setups: chunk upload is impossible** | Real run (item `/sitecore/content/MyTenant/MySite/Home/Data-migrate`, SingleItem, KeepExistingItem): auth, initiate and status all OK, with 1 chunk set / 1 chunk ready in 2 s. `PUT …/chunks/0` on the local CM → `500 {"Error":"The Azure Blob Storage container name is invalid."}`. The target side of the Content Transfer API stores chunks in Azure Blob Storage, which a **default local container setup does not have**. **Decision (maintainer):** don't require users to add blob storage. Use the Item Transfer **file source** instead (see "File-source route" below). |
| U3 | Which auth does local accept? | **Client-credentials token accepted** (organisation automation client) | A token from `auth.sitecorecloud.io` (client_credentials, scope includes `xmcloud.cm:admin`, org claims) returned `200` from local `GET /ItemsTransfer/sources/blobs`, `/sources/files`, `/transfers`. Not yet tested with an *environment* automation client. Device-code login remains the fallback. Earlier observation: | An unauthenticated Item Transfer call redirects (`302`) to `https://auth.sitecorecloud.io/authorize?client_id=we67e2gGRO0HIfglz23Yypp4T5Rshu86&…&organization_id=&redirect_uri=https://xmcloudcm.localhost/identity/signin-auth0`. The local CM federates to Sitecore Cloud Auth0. Device-code start with the CLI client id `Chi8EwfFnEejksk3Sed9hlalGiM9B2v7` is **accepted** by Auth0 (returned a user code; login not completed). |
| U4 | Item Transfer API on local CM? | **Yes (routes present)** | Unauthenticated `GET /sitecore/shell/api/v3/ItemsTransfer/sources/blobs` → `302` with JSON `{"Message":"Authorization has been denied for this request."}`. Unknown route → `404` HTML. Blob storage backend still unknown. |
| U5 | Delayed replay of a transferId | Deferred (bundles are v1.1) | — |
| U6 | Source chunk expiry | Deferred (bundles are v1.1) | — |
| U7 | Node TLS to local Traefik | **Confirmed: needs `NODE_EXTRA_CA_CERTS`** | Issuer `mkcert development CA`. With `NODE_EXTRA_CA_CERTS=%LOCALAPPDATA%\mkcert\rootCA.pem` → requests succeed. Without it → `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. Windows `curl` (schannel) additionally fails with `CRYPT_E_NO_REVOCATION_CHECK`, which doesn't matter because the app uses Node. |

## File-source route (chosen direction)

Item Transfer API endpoints on the local CM, read with the token above:

| Endpoint | Result |
| --- | --- |
| `GET /ItemsTransfer/sources/files` | `200 {"Sources":[],…}`: **file sources are supported** |
| `GET /ItemsTransfer/sources/blobs` | `200`, empty |
| `GET /ItemsTransfer/transfers`, `/history`, `/transfers/databases/master/sources` | `200`, empty |
| `GET /ItemsTransfer/sources`, `/sources/filesystem` | `404` |

**Delivering a file to the CM needs no Docker access.** The default compose mounts
`local-containers\docker\deploy\platform` → `C:\deploy` on the cm service, and the development
entrypoint syncs it into the web root. Test: writing a dummy
`docker\deploy\platform\App_Data\sitecore transferred items\master\content-courier-probe.raif`
made it appear in `GET /sources/files` as `{"FileName":"content-courier-probe.raif","DatabaseName":"master"}`
within ~5 s. Deleting it removed it from the list immediately. (The probe was never consumed.)

### Result: every Sitecore transfer API needs Azure Blob on the target (2026-11-11)

- No API returns an assembled `.raif` (confirmed from the OpenAPI bundles at
  `api-docs.sitecore.com/_bundle/sai/{item,content}-transfer-api/index.json`).
- We generated a **valid** `.raif` ourselves with the sanctioned writer package
  `Sitecore.XmCloud.Data.ItemsTransfer` 1.6.1483 (`tools/raif-writer/`; one folder item, 384 bytes)
  and delivered it via the deploy folder. The CM saw it (`/sources/files`, and present in
  `C:\inetpub\wwwroot\App_Data\sitecore transferred items\master\`).
- **v3** `POST /transfers/databases/master/sources?fileName=…` → `400 "Blob validation failed"`. CM log
  (`ContentTransfer.log`): `NullReferenceException` in `Azure.Storage.Blobs.BlobContainerClient.GetBlobClient`
  ← `AzureTransferFileBlobProvider.BlobExists` ← `ItemsTransferV3Controller.ValidateBlob`. The v3
  controller validates against the blob store even for file sources.
- **v2** `GET /sitecore/shell/api/v2/ItemsTransfer/ConsumeFile?databaseName=master&fileName=file://…` →
  `400 "Cannot initialize blob. Error message: Object reference not set to an instance of an object."`
  (`/Explore` does list the file as `SourceType: FileSystem`.)

**Conclusion:** on a default local container setup (no blob storage), **neither** the Content Transfer
API **nor** the Item Transfer API (v2 or v3, blob or file source) can load content. A local route must
not depend on these APIs. Probe files were removed afterwards; nothing was consumed.

## Serialization route: end-to-end result (2026-11-11)

Through the production build of the app (`runLocalSerialize` → `/api/local/serialize-push`):

| Run | Result |
| --- | --- |
| Preflight | All CM checks ok. `blobStorage`: warn ("No blob storage", read-only probe `GET /sources/blobs/{missing}` → `500 Cannot read blob data.`). `project`: Sitecore CLI 6.0.23, endpoint `default` (`https://xmcloudcm.localhost`) |
| What-if | `[master] [A] /sitecore/content/MyTenant/MySite/Home/Data-migrate (4ddc3fdd-…)`, 1 change |
| Real push (SingleItem, KeepExistingItem → CreateOnly) | 1 created, "Changes have been applied to Sitecore endpoint default … DB: master", ~6 s |
| What-if again | 0 changes after evaluating 1 item: the item exists locally |
| `git status` of the container project | Empty before and after (temporary module removed) |

Note: a consume-of-missing-file probe can't detect blob storage, because the CM checks file
existence (`400 File does not exist.`) before touching blob storage.

## Notes for implementation

- Probes must use `redirect: "manual"`. The CM answers with `302` both for "route missing" (to
  `notfound.aspx`) and for Item Transfer "not authorised" (with JSON), so following redirects hides
  the signal.
- Preflight TLS fix text: `NODE_EXTRA_CA_CERTS` must be in the shell environment before `node`
  starts. `.env` files are read too late to affect TLS trust.
