import { Button } from "@unisson/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@unisson/ui/components/dropdown-menu";
import { Moon, Sun } from "lucide-react";
import { useCallback } from "react";

import { useTheme } from "@/components/theme-provider";

export function ModeToggle() {
  const { setTheme } = useTheme();
  const setLightTheme = useCallback(() => setTheme("light"), [setTheme]);
  const setDarkTheme = useCallback(() => setTheme("dark"), [setTheme]);
  const setSystemTheme = useCallback(() => setTheme("system"), [setTheme]);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="icon" variant="outline" />}>
        <Sun className="h-[1.2rem] w-[1.2rem] rotate-0 opacity-100 transition-[opacity,rotate] motion-reduce:transition-none dark:-rotate-90 dark:opacity-0" />
        <Moon className="absolute h-[1.2rem] w-[1.2rem] rotate-90 opacity-0 transition-[opacity,rotate] motion-reduce:transition-none dark:rotate-0 dark:opacity-100" />
        <span className="sr-only">Changer de thème</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={setLightTheme}>Clair</DropdownMenuItem>
        <DropdownMenuItem onClick={setDarkTheme}>Sombre</DropdownMenuItem>
        <DropdownMenuItem onClick={setSystemTheme}>Système</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
