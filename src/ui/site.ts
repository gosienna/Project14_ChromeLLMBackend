// The This site view on a page of its own (ui/site.html); Settings shows the same view.

import "./embed";
import { siteView } from "./site-view";

siteView(document.getElementById("app")!, { title: true });
