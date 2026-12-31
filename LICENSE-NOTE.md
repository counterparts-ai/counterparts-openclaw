# Licence note

This repository holds two small things, and none of the Counterparts software:

- the memory plugin: a thin TypeScript wrapper (`src/`, built to `dist/`) that starts the
  local Counterparts server and passes calls to it, with its tests in `tests/` and
  `scripts/`. It holds no copy of the server's tool descriptions: the plugin reads them
  from the server on the person's own computer when it starts;
- the hosted skill in `hosted-skill/`: one skill file.

The Counterparts software (the hosted service and the `counterparts` npm package) is
source-available under the Business Source License 1.1, which is not an OSI licence. Its
text is at https://github.com/mlapeter/counterparts/blob/master/LICENSE

The files in this repository are under the MIT licence (see `LICENSE`). That licence
covers this configuration, wrapper code and text only, not the Counterparts software the
wrapper starts.
