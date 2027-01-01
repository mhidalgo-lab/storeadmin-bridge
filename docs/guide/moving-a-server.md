# Moving a server

Unofficial and not affiliated with Adobe.

`admin config export` writes the configuration of a team server to a file, and `admin config import` merges such a file into
another one. Use it to move to another machine or to Cloudflare, or to set up staging like production
([ADR-0031](../adr/0031-configuration-files.md)). Only an owner can do either.

This is not a backup. The file holds no secret, no audit log, no usage and no devices. To keep everything, back up the database
and the master key ([self-hosting](self-hosting.md)).

## 1. Export

On the old server, or with `SAB_ADMIN_URL` and `SAB_ADMIN_TOKEN` from anywhere:

```sh
storeadmin-bridge admin config export --out config.json
```

The file is made with mode 0600. It names people and stores, so keep it private. The command lists the credentials you will have
to enter again.

## 2. Prepare the new server

Set it up and make the first owner. Deploy the same [code extensions](code-extensions.md): the file only names them. Then run
the dry run, and apply it (step 3): this makes the stores. Add each credential under the same store and name:

```sh
storeadmin-bridge admin credential add --store shop --name main --kind oauth --secret-stdin
```

## 3. Import

```sh
storeadmin-bridge admin config import --in config.json
```

Nothing changes. It shows every new record and every difference, and two lists: what the file switches on, and what else gives
more access. Read them. The file is not signed: anyone who could edit it could have added an owner.

```sh
storeadmin-bridge admin config import --in config.json --apply --plan sha256:... --allow-switches --allow-wider-access
```

- `--plan` is the digest the dry run printed. When the server or the file changed since, nothing is applied.
- Give the two `--allow-` flags only for lists you agree with. Without a needed one, nothing at all is applied.
- `--update` changes records that exist and differ. Give it to the dry run too.

Workspaces that wait for a credential are skipped, with their grants. After you add it, run the import again.

An import never deletes, never changes an account, never moves a store to another address and never points a workspace at
another credential. Do those by hand.

## 4. After

- People sign in on the new server and connect their apps and devices again. Tokens do not move.
- Personal workspaces: each person adds their own store login again.
- Test the credentials: `storeadmin-bridge admin credential test main`.
