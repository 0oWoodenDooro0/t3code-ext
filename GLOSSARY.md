# t3code-ext

Non-invasive extension host platform for T3 Code Desktop, delivering isolated Shadow DOM UI extensions and read-only local data services over Chrome DevTools Protocol.

## Platform Language

**Host App**:
The running T3 Code Desktop application instance that `t3code-ext` attaches to and augments.
_Avoid_: Client, IDE, Electron app

**Sidecar**:
The local background Node.js process that maintains the CDP connection to the Host App, runs Extension Backends, and coordinates UI state.
_Avoid_: Daemon, server, agent

**Extension Host**:
The `t3code-ext` runtime that manages installed Extensions, enforces declared Permissions, injects isolated Shadow DOM bundles into the Host App, and exposes shared services.
_Avoid_: Plugin loader, runner, framework

**Extension**:
An installable package augmenting the Host App with UI surfaces, settings, and optional Sidecar backend logic.
_Avoid_: Plugin, addon, mod

**Extension Manifest**:
The `plugin.json` metadata file declaring an Extension's identity, API version, Permissions, frontend/backend entry points, and static assets.
_Avoid_: Config, descriptor

**Permission**:
A declared access grant (`ui`, `agent`, `storage`, `server`) in an Extension Manifest that gates which Host APIs and backend runtimes the Extension Host exposes to that Extension.
_Avoid_: Capability, scope, role

**Extensions Manager**:
The built-in Shadow DOM panel injected by the Extension Host for toggling Extensions, inspecting Permissions, configuring Extension settings, and installing Extensions from URLs, local paths, or the Registry.
_Avoid_: Marketplace, store, settings page

**Registry**:
The curated `registry/index.json` catalog of discoverable Extensions shipped with `t3code-ext`.
_Avoid_: Marketplace, index, repo list

**Agent State Service**:
The read-only Host service that synthesizes active thread status, provider/model identity, context usage, and subagent states from local T3 Code storage and DOM signals for Extensions with the `agent` Permission.
_Avoid_: State reader, thread watcher, telemetry service

**Extension Backend**:
An optional Node.js ESM module (`entries.server`) loaded inside the Sidecar for Extensions with the `server` Permission to perform local data access and respond to frontend RPC calls.
_Avoid_: Server plugin, worker, helper

**Mount Anchor**:
A specific native DOM region in the Host App where an Extension UI surface attaches; when absent, that surface is silently omitted rather than rendered in a floating fallback.
_Avoid_: Slot, container, hook

## First-Party Monitor Terms (migrating to `t3ext-agy-monitor`)

**Status Capsule**:
The compact monitoring bar displaying 1–5 user-selected live session metrics, with a hover summary, click popover, and right-click refresh.
_Avoid_: Pill, badge, status widget

**Composer Ring**:
The visual progress indicator framing the Host App's composer input, representing remaining context window capacity, a Soft Budget, or active model quota.
_Avoid_: Quota border, progress bar

**Soft Budget**:
A user-defined local ceiling in USD or tokens used to track session or model spend when provider-side quota data is unavailable.
_Avoid_: Quota, rate limit, allowance

**Quota Provider**:
A pluggable source of remaining per-model quota; inactive by default until native provider quota becomes available.
_Avoid_: Billing API, rate-limit client

**Context Breakdown**:
The exact token distribution of a conversation's latest request across seven categories (`User Messages`, `Assistant & Thinking`, `Tool Calls`, `Tool Results`, `Subagent Notifications`, `Checkpoints`, and `System & Tools Overhead`), switchable between main agent and subagents.
_Avoid_: 10-category estimate, prompt breakdown

**Unified Timeline**:
The chronological, filterable merged view of historical and live steps across the main thread and its direct or nested subagents, delegated tasks, and swarm workers.
_Avoid_: Activity feed, trace log

**Stage Progress**:
A brief in-place progress summary shown during consecutive tool calls that automatically collapses into the turn's duration bar once the turn finishes.
_Avoid_: Loading spinner, toast

**Overview Panel**:
The collapsible right-side drawer displaying the current execution stage, per-step duration, and per-model local cumulative usage (or remaining quota when a Quota Provider is active).
_Avoid_: Sidebar, inspector
