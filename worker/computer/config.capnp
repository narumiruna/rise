using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "local", http = (), service = "rise")],
  services = [
    (name = "rise", worker = (
      compatibilityDate = "2026-12-08",
      compatibilityFlags = ["experimental"],
      modules = [(name = "main.mjs", esModule = embed "dist.mjs")],
      bindings = [
        (name = "COMPUTER", durableObjectNamespace = (className = "Computer")),
        (name = "LOADER", workerLoader = ()),
      ],
      durableObjectNamespaces = [(className = "Computer", uniqueKey = "rise-computers", enableSql = true)],
      durableObjectStorage = (localDisk = "storage"),
    )),
    (name = "storage", disk = (writable = true)),
    (name = "internet", network = (allow = [])),
  ],
);
