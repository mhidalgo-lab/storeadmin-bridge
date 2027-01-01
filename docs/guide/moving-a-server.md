# Moving a server

Unofficial and not affiliated with Adobe.

`admin config export` writes the configuration of a team server to a file, and `admin config import` merges such a file into
another one. Use it to move to another machine or to Cloudflare, or to set up a second server like the first
([ADR-0031](../adr/0031-configuration-files.md)). Only an owner can do either.

This is not a backup. The file holds no secret, no audit log, no usage and no devices. To keep everything, back up the database
and the master key ([self-hosting](self-hosting.md)).

## 1. Export

On the old server, or with `SAB_ADMIN_URL` and `SAB_ADMIN_TOKEN` from anywhere:

<!-- check-guide -->
```sh
storeadmin-bridge admin config export --out config.json
```

The file is made with mode 0600. Windows has no such modes: there the file has the permissions of its folder. It names people
and stores, so keep it private. The command lists the credentials you will have to enter again.

## 2. Prepare the new server

Set it up and make the first owner. **Deploy the same [code extensions](code-extensions.md) before you import**: the file only
names them, by id, version and digest. One that is missing, or declares something else, stays off, with its grants, and the plan
says so; deploy it and import again. When you import on the database itself, name them in `SAB_CODE_EXTENSIONS` for the command
too.

## 3. Import

<!-- check-guide -->
```sh
storeadmin-bridge admin config import --in config.json
```

Nothing changes. It shows every new record and every difference, what a new extension version can do, and two lists: what the
file switches on, and what else gives more access. Read them. The file is not signed: anyone who could edit it could have
added an owner. Put the digest it printed in place of `sha256:...`:

<!-- check-guide -->
```sh
storeadmin-bridge admin config import --in config.json --apply --plan sha256:... --allow-switches --allow-wider-access
```

- `--plan` is the digest of the dry run. When the server or the file changed since, nothing is applied.
- Give the two `--allow-` flags only for lists you agree with. Without a needed one, nothing at all is applied.
- `--update` changes records that exist and differ. Give it to the dry run too. A record that the file names is then as the
  file says: a store view, an address of the Admin or a quota that the file does not have is removed.

An import never deletes, never changes an account, never moves a store to another address and never points a workspace at
another credential. Do those by hand.

## 4. Enter the credentials

The stores are there now, and the shared workspaces are waiting. Add each credential of the list under the same store and
name. It asks for the secret:

<!-- check-guide -->
```sh
storeadmin-bridge admin credential add --store shop --name main --kind oauth --secret-stdin
```

Then import again, as in step 3: the dry run, and apply the plan it shows.

<!-- check-guide -->
```sh
storeadmin-bridge admin config import --in config.json
storeadmin-bridge admin config import --in config.json --apply --plan sha256:... --allow-switches --allow-wider-access
```

## 5. After

- People sign in on the new server and connect their apps and devices again. Tokens do not move.
- Personal workspaces: each person adds their own store login again.
- Test the credentials. Two stores can have a credential of the same name, so take the id from the list:

<!-- check-guide -->
```sh
storeadmin-bridge admin credential list --store shop
storeadmin-bridge admin credential test <id>
```

## Stores with other addresses (a staging server)

The file holds the addresses of the stores it came from, and an import does not translate them.

- A store the new server does not have is made with the address in the file. Imported as it is, a staging server would call
  the same stores as the old one.
- A store the new server has under the same name, with another address, is skipped, and so are its credentials, workspaces and
  grants.

To move to other stores, edit a copy of the file before the import, on a server that does not have the store yet. Change `url`
under `stores` (`https://`, host in lower case, no `/` at the end), and change or remove `storeAdminUrl` and `storeView` under
`workspaces`. Leave `manifest` and `digest` under `extensions` as they are.
