// ui/workflow.html: the workflow tab (page.ts), or one block in a tab of its own (block-view.ts)
// when the address names a block.

if (new URLSearchParams(location.search).get("block")) void import("./block-view");
else void import("./page");
