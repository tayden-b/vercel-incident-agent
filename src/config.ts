// Reads incident.config.json and says plainly what's wrong with it.
import { readFileSync } from "node:fs";
import type { Project } from "./types.ts";

export type Config = {
  projects: Project[];
  phoneNumber?: string; // the one number that gets texts
  dryRun: boolean;      // when true, nothing on Vercel is changed
  approvePage?: { url: string }; // to approve from a phone. Its secret is in the Keychain
};

export function readConfig(file = "incident.config.json"): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Can't read ${file}. Copy incident.config.example.json to start. ${String(error)}`);
  }
  return parseConfig(raw);
}

export function parseConfig(raw: unknown): Config {
  const config = object(raw, "the settings file");
  if (!Array.isArray(config.projects) || config.projects.length === 0) fail("projects must list at least one project");

  const projects = config.projects.map((item: unknown, index: number): Project => {
    const p = object(item, `projects[${index}]`);
    const where = `projects[${index}].`;
    const project: Project = {
      name: text(p.name, where + "name"),
      path: text(p.path, where + "path"),
      vercelProject: text(p.vercelProject, where + "vercelProject"),
      url: text(p.url, where + "url"),
      pages: texts(p.pages, where + "pages"),
      checks: texts(p.checks, where + "checks"),
    };
    if (p.root !== undefined) project.root = text(p.root, where + "root");

    // The name ends up in folder names.
    if (!/^[a-z0-9_-]+$/i.test(project.name)) fail(`${where}name can only use letters, numbers, - and _`);
    if (!/^https?:\/\//.test(project.url)) fail(`${where}url must start with http:// or https://`);
    if (project.pages.some((page) => !page.startsWith("/"))) fail(`${where}pages must each start with /`);
    // With no checks, every fix would pass.
    if (project.checks.length === 0) fail(`${where}checks needs at least one command`);
    return project;
  });

  if (new Set(projects.map((p) => p.name)).size !== projects.length) fail("two projects have the same name");

  let approvePage: Config["approvePage"];
  if (config.approvePage !== undefined) {
    const page = object(config.approvePage, "approvePage");
    if (page.bypassSecret !== undefined) fail("approvePage.bypassSecret belongs in the Keychain now, so take it out (see approve-page/README.md)");
    approvePage = { url: text(page.url, "approvePage.url") };
    // The secret is sent to this address, so it mustn't travel in the open.
    if (!/^https:\/\//.test(approvePage.url)) fail("approvePage.url must start with https://");
  }

  return {
    projects,
    phoneNumber: config.phoneNumber === undefined ? undefined : text(config.phoneNumber, "phoneNumber"),
    // Only an explicit false turns dry run off.
    dryRun: config.dryRun !== false,
    approvePage,
  };
}

function fail(message: string): never {
  throw new Error(`Bad settings: ${message}.`);
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "") fail(`${name} must be some text`);
  return value;
}

function texts(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) fail(`${name} must be a list`);
  return value.map((item) => text(item, name));
}
