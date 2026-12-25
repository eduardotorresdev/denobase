import "./pb.js";
import "./store.js";
import { layout } from "./layout.js";
import { initRouter } from "./router.js";

app.pb.authStore.onChange((_token, record) => app.store.authEmail = record?.email || "", true);

document.body.prepend(layout());
initRouter();
