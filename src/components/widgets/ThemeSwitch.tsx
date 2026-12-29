"use client";

import { useTheme } from "next-themes";
import { useEffect, useRef, useState } from "react";
import { BsMoonStarsFill, BsSunFill } from "react-icons/bs";
import { Button } from "@/components/ui/button-enhanced";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";

import { useT } from "@/lib/i18n";
import { onLoadedThemePref, recordThemePref } from "@/lib/persistPrefs";

const ThemeSwitch = () => {
	const { t } = useT();
	const [mounted, setMounted] = useState(false);
	const { theme, resolvedTheme, setTheme } = useTheme();
	const setThemeRef = useRef(setTheme);
	setThemeRef.current = setTheme;
	const userToggledRef = useRef(false);

	// Apply saved theme from Electron userData/preferences.json ONCE on startup
	// (never overwrite a live user toggle when setTheme identity changes)
	useEffect(() => {
		return onLoadedThemePref((savedTheme) => {
			if (userToggledRef.current) return;
			setThemeRef.current(savedTheme);
			if (typeof document !== "undefined") {
				document.documentElement.setAttribute("data-theme", savedTheme);
			}
		});
	}, []);

	// Sync theme cleanly when restored from a `.bzproj` workspace project
	useEffect(() => {
		const onProjectTheme = (ev: Event) => {
			const next = (ev as CustomEvent<string>).detail;
			if (next !== "dark" && next !== "light") return;
			setThemeRef.current(next);
			if (typeof document !== "undefined") {
				document.documentElement.setAttribute("data-theme", next);
			}
		};
		window.addEventListener("pelagic:set-theme", onProjectTheme);
		return () => window.removeEventListener("pelagic:set-theme", onProjectTheme);
	}, []);

	// useEffect only runs on the client, so now we can safely show the UI
	useEffect(() => {
		setTimeout(() => {
			setMounted(true);
		}, 0);
	}, []);

	if (!mounted) return null;

	const activeTheme =
		resolvedTheme === "light" || theme === "light" ? "light" : "dark";

	const handleToggle = () => {
		const next = activeTheme === "light" ? "dark" : "light";
		userToggledRef.current = true;
		setTheme(next);
		if (typeof document !== "undefined") {
			document.documentElement.setAttribute("data-theme", next);
		}
		recordThemePref(next);
	};

	return (
		<Tooltip delayDuration={500}>
			<TooltipTrigger asChild>
				<Button
					variant="ghost"
					size="icon"
					className="cursor-pointer"
					aria-label={activeTheme === "dark" ? t.switchToLight : t.switchToDark}
					onClick={handleToggle}
				>
					{activeTheme === "light" ? (
						<BsMoonStarsFill className="size-6" />
					) : (
						<BsSunFill className="size-6" />
					)}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom" align="start">
				{activeTheme === "dark" ? (
					<span>{t.switchToLight}</span>
				) : (
					<span>{t.switchToDark}</span>
				)}
			</TooltipContent>
		</Tooltip>
	);
};

export default ThemeSwitch;
