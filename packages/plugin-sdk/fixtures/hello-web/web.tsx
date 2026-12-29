import { Button } from "@t3tools/plugin-sdk/ui";
import { defineWebPlugin } from "@t3tools/plugin-sdk/web";
import { useState } from "react";

export default defineWebPlugin({
  activate(api) {
    api.settings.registerPanel(function HelloPanel() {
      const [greeting, setGreeting] = useState("Say hello");
      return <Button onClick={() => setGreeting("Hello")}>{greeting}</Button>;
    });
  },
});
