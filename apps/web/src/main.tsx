import { QueryClientProvider } from "@tanstack/react-query";
import {
  createRouter,
  defaultParseSearch,
  RouterProvider,
} from "@tanstack/react-router";
import ReactDOM from "react-dom/client";

import Loader from "./components/loader";
import { routeTree } from "./routeTree.gen";
import { orpc, queryClient } from "./utils/orpc";

const router = createRouter({
  routeTree,
  parseSearch: (raw) => {
    const search: Record<string, unknown> = defaultParseSearch(raw);
    // A pairing code like 23456E22 loses its spelling when parsed as JSON.
    for (const key of ["code", "user_code"]) {
      if (typeof search[key] === "number") {
        search[key] = new URLSearchParams(raw).get(key);
      }
    }
    return search;
  },
  defaultPreload: "intent",
  scrollRestoration: true,
  defaultPendingComponent: () => <Loader />,
  context: { orpc, queryClient },
  Wrap: function WrapComponent({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.querySelector("#app");

if (!rootElement) {
  throw new Error("Root element not found");
}

if (!rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement);
  root.render(<RouterProvider router={router} />);
}
