#!/usr/bin/env python3
"""LLM Council GUI (Tkinter; no extra dependencies beyond httpx).

Put the .exe (or this script) in the folder where you want llms.txt, prompt.txt,
results/ and consensus.md to live, e.g. C:\\code\\llm_runner.
"""
import os
import queue
import subprocess
import sys
import time
import tkinter as tk
from tkinter import messagebox, simpledialog, ttk

import engine
import providers

ON, OFF = "\u2611", "\u2610"  # ☑ ☐


def short(spec: str) -> str:
    name = spec.split(":", 1)[-1].split("/")[-1]
    return name if len(name) <= 26 else name[:25] + "\u2026"


def read_llms_file(path) -> list[tuple[bool, str]]:
    """Parse llms.txt; '# provider:model' lines come back unchecked."""
    if not path.exists():
        return [(bool(providers.get_key(providers.parse_spec(s)[0])), s)
                for s in providers.default_specs()]
    out, seen = [], set()
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        raw = line.strip()
        if not raw:
            continue
        checked = not raw.startswith("#")
        body = raw.lstrip("#").strip().split("#", 1)[0].strip()
        try:
            providers.parse_spec(body)
        except ValueError:
            continue
        if body not in seen:
            seen.add(body)
            out.append((checked, body))
    return out


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("LLM Council")
        self.geometry("1320x820")
        self.minsize(1000, 620)
        style = ttk.Style(self)
        style.theme_use("vista" if "vista" in style.theme_names() else "clam")
        style.configure("Treeview", rowheight=24)

        self.dir = engine.app_dir()
        self.llms_path = self.dir / "llms.txt"
        engine.apply_saved_keys()
        self.q: queue.Queue = queue.Queue()
        self.job = None
        self.iid: dict[str, str] = {}          # spec -> tree row id
        self.running: dict[str, float] = {}    # spec -> start time
        self.outputs: dict[str, str] = {}      # spec -> response text or error
        self.text_of: dict[str, tk.Text] = {}  # tab widget path -> Text

        self._build()
        self.load_models()
        pf = self.dir / "prompt.txt"
        if pf.exists():
            self.prompt.insert("1.0", pf.read_text(encoding="utf-8-sig"))
        self.set_status(f"Working folder: {self.dir}")
        self.after(100, self.poll)
        self.after(1000, self.tick)

    # ------------------------------------------------------------------ UI
    def _build(self):
        bar = ttk.Frame(self, padding=(8, 6))
        bar.pack(fill="x")
        ttk.Button(bar, text="API keys\u2026", command=self.keys_dialog).pack(side="left")
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=8)
        self.btn_disc = ttk.Button(bar, text="Discover models", command=self.on_discover)
        self.btn_disc.pack(side="left")
        ttk.Label(bar, text="per provider:").pack(side="left", padx=(8, 2))
        self.per = tk.IntVar(value=1)
        ttk.Spinbox(bar, from_=1, to=12, width=3, textvariable=self.per).pack(side="left")
        self.verify = tk.BooleanVar(value=True)
        ttk.Checkbutton(bar, text="verify", variable=self.verify).pack(side="left", padx=6)
        ttk.Separator(bar, orient="vertical").pack(side="left", fill="y", padx=8)
        self.btn_run = ttk.Button(bar, text="Run \u25B6  (Ctrl+Enter)", command=self.on_run)
        self.btn_run.pack(side="left")
        self.btn_cancel = ttk.Button(bar, text="Cancel", command=self.on_cancel,
                                     state="disabled")
        self.btn_cancel.pack(side="left", padx=6)
        ttk.Button(bar, text="Open folder", command=self.open_folder).pack(side="right")
        ttk.Button(bar, text="Copy tab", command=self.copy_tab).pack(side="right", padx=6)

        panes = ttk.PanedWindow(self, orient="horizontal")
        panes.pack(fill="both", expand=True, padx=8, pady=(0, 4))

        # ---- left: prompt, models, options
        left = ttk.Frame(panes)
        panes.add(left, weight=1)
        pf = ttk.LabelFrame(left, text="Prompt", padding=4)
        pf.pack(fill="both", expand=True)
        self.prompt = tk.Text(pf, height=10, wrap="word", font=("Segoe UI", 10),
                              padx=6, pady=4, undo=True)
        psb = ttk.Scrollbar(pf, command=self.prompt.yview)
        self.prompt.configure(yscrollcommand=psb.set)
        psb.pack(side="right", fill="y")
        self.prompt.pack(fill="both", expand=True)
        self.bind("<Control-Return>", lambda e: self.on_run())

        mf = ttk.LabelFrame(left, text="Models (click \u2611 to include)", padding=4)
        mf.pack(fill="both", expand=True, pady=(6, 0))
        self.tree = ttk.Treeview(mf, columns=("sel", "model", "status"), show="headings",
                                 selectmode="browse", height=10)
        self.tree.heading("sel", text="")
        self.tree.heading("model", text="provider:model")
        self.tree.heading("status", text="status")
        self.tree.column("sel", width=34, anchor="center", stretch=False)
        self.tree.column("model", width=250)
        self.tree.column("status", width=110, stretch=False)
        self.tree.tag_configure("ok", foreground="#1a7f37")
        self.tree.tag_configure("fail", foreground="#c62828")
        self.tree.tag_configure("run", foreground="#1565c0")
        self.tree.tag_configure("dim", foreground="#888888")
        tsb = ttk.Scrollbar(mf, command=self.tree.yview)
        self.tree.configure(yscrollcommand=tsb.set)
        tsb.pack(side="right", fill="y")
        self.tree.pack(fill="both", expand=True)
        self.tree.bind("<Button-1>", self.on_tree_click)
        self.tree.bind("<<TreeviewSelect>>", self.on_tree_select)

        mb = ttk.Frame(left)
        mb.pack(fill="x", pady=(4, 0))
        ttk.Button(mb, text="Add\u2026", command=self.add_model).pack(side="left")
        ttk.Button(mb, text="Remove", command=self.remove_model).pack(side="left", padx=4)
        ttk.Button(mb, text="All", command=lambda: self.set_all(True)).pack(side="left")
        ttk.Button(mb, text="None", command=lambda: self.set_all(False)).pack(side="left", padx=4)

        of = ttk.LabelFrame(left, text="Options", padding=6)
        of.pack(fill="x", pady=(6, 0))
        ttk.Label(of, text="Judge:").grid(row=0, column=0, sticky="w")
        self.judge = tk.StringVar(value="Auto")
        self.judge_box = ttk.Combobox(of, textvariable=self.judge, values=["Auto"])
        self.judge_box.grid(row=0, column=1, columnspan=3, sticky="ew", padx=4)
        ttk.Label(of, text="Model timeout (s):").grid(row=1, column=0, sticky="w", pady=(4, 0))
        self.timeout = tk.IntVar(value=240)
        ttk.Spinbox(of, from_=20, to=3600, increment=30, width=6,
                    textvariable=self.timeout).grid(row=1, column=1, sticky="w", padx=4, pady=(4, 0))
        ttk.Label(of, text="Judge timeout (s):").grid(row=1, column=2, sticky="e", pady=(4, 0))
        self.jtimeout = tk.IntVar(value=300)
        ttk.Spinbox(of, from_=20, to=3600, increment=30, width=6,
                    textvariable=self.jtimeout).grid(row=1, column=3, sticky="w", padx=4, pady=(4, 0))
        of.columnconfigure(1, weight=1)

        # ---- right: results notebook
        right = ttk.Frame(panes)
        panes.add(right, weight=3)
        self.nb = ttk.Notebook(right)
        self.nb.pack(fill="both", expand=True)
        self.cons_frame, self.cons_text = self.make_text(self.nb, mono=False)
        self.model_frame, self.model_text = self.make_text(self.nb)
        self.all_frame, self.all_text = self.make_text(self.nb)
        self.log_frame, self.log_text = self.make_text(self.nb)
        self.nb.add(self.cons_frame, text="Consensus")
        self.nb.add(self.model_frame, text="Model output")
        self.nb.add(self.all_frame, text="All responses")
        self.nb.add(self.log_frame, text="Log")
        self.set_text(self.model_text, "Click a model in the list (on its name, not the "
                      "checkbox) to see its response here.")
        self.set_text(self.cons_text, "Enter a prompt, tick some models, and press Run.\n\n"
                      "Use \u201CDiscover models\u201D to find working model names for every "
                      "provider you have a key for; it writes llms.txt automatically.")

        self.status = tk.StringVar()
        ttk.Label(self, textvariable=self.status, relief="sunken", anchor="w",
                  padding=(6, 2)).pack(fill="x", side="bottom")

    def make_text(self, parent, mono=True):
        f = ttk.Frame(parent)
        t = tk.Text(f, wrap="word", state="disabled", padx=10, pady=8,
                    font=("Consolas", 10) if mono else ("Segoe UI", 10))
        sb = ttk.Scrollbar(f, command=t.yview)
        t.configure(yscrollcommand=sb.set)
        sb.pack(side="right", fill="y")
        t.pack(fill="both", expand=True)
        self.text_of[str(f)] = t
        return f, t

    @staticmethod
    def set_text(t: tk.Text, s: str):
        t.configure(state="normal")
        t.delete("1.0", "end")
        t.insert("1.0", s)
        t.configure(state="disabled")

    def log(self, msg: str):
        t = self.log_text
        t.configure(state="normal")
        t.insert("end", f"[{time.strftime('%H:%M:%S')}] {msg}\n")
        t.see("end")
        t.configure(state="disabled")

    def set_status(self, s: str):
        self.status.set(s)

    # -------------------------------------------------------------- models
    def load_models(self):
        self.tree.delete(*self.tree.get_children())
        self.iid.clear()
        for checked, spec in read_llms_file(self.llms_path):
            self.add_row(checked, spec)
        self.refresh_judge_values()

    def add_row(self, checked: bool, spec: str):
        if spec in self.iid:
            return
        p, _ = providers.parse_spec(spec)
        has_key = bool(providers.get_key(p))
        self.iid[spec] = self.tree.insert(
            "", "end", values=(ON if checked else OFF, spec, "" if has_key else "no key"),
            tags=("" if has_key else "dim",))

    def get_models(self) -> list[tuple[bool, str]]:
        return [(self.tree.set(i, "sel") == ON, self.tree.set(i, "model"))
                for i in self.tree.get_children()]

    def save_models(self):
        lines = ["# Managed by LLM Council. Unticked models are commented out.", ""]
        lines += [spec if c else f"# {spec}" for c, spec in self.get_models()]
        self.llms_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def refresh_judge_values(self):
        self.judge_box.configure(values=["Auto"] + [s for _, s in self.get_models()])

    def on_tree_click(self, e):
        if self.tree.identify("region", e.x, e.y) == "cell" \
                and self.tree.identify_column(e.x) == "#1":
            row = self.tree.identify_row(e.y)
            if row:
                cur = self.tree.set(row, "sel")
                self.tree.set(row, "sel", OFF if cur == ON else ON)
                return "break"

    def set_all(self, on: bool):
        for i in self.tree.get_children():
            self.tree.set(i, "sel", ON if on else OFF)

    def add_model(self):
        s = simpledialog.askstring("Add model", "provider:model\n(e.g. openai:gpt-5, "
                                   "nvidia:meta/llama-3.3-70b-instruct)", parent=self)
        if not s:
            return
        try:
            providers.parse_spec(s)
        except ValueError as e:
            messagebox.showerror("Bad model", str(e), parent=self)
            return
        self.add_row(True, s.strip())
        self.refresh_judge_values()

    def remove_model(self):
        for row in self.tree.selection():
            spec = self.tree.set(row, "model")
            self.iid.pop(spec, None)
            self.tree.delete(row)
        self.refresh_judge_values()

    def set_row_status(self, spec: str, text: str, tag: str = ""):
        row = self.iid.get(spec)
        if row:
            self.tree.set(row, "status", text)
            self.tree.item(row, tags=(tag,))

    # ----------------------------------------------------------------- keys
    def keys_dialog(self):
        d = tk.Toplevel(self)
        d.title("API keys")
        d.transient(self)
        d.resizable(False, False)
        frm = ttk.Frame(d, padding=12)
        frm.pack()
        ttk.Label(frm, text="Keys are also read from environment variables "
                  "(e.g. OPENAI_KEY). Leave a box empty to keep the current value.",
                  wraplength=520).grid(row=0, column=0, columnspan=4, sticky="w", pady=(0, 8))
        entries, status = {}, {}
        for r, p in enumerate(providers.KEY_ENV, start=1):
            ttk.Label(frm, text=p).grid(row=r, column=0, sticky="w", pady=2)
            e = ttk.Entry(frm, width=48, show="\u2022")
            e.grid(row=r, column=1, padx=6)
            lbl = ttk.Label(frm, text="")
            lbl.grid(row=r, column=2, sticky="w")
            ttk.Button(frm, text="Clear", width=6,
                       command=lambda p=p: (engine.forget_key(p), refresh())).grid(row=r, column=3)
            entries[p], status[p] = e, lbl

        def refresh():
            for p, lbl in status.items():
                lbl.configure(text="\u2714 set" if providers.get_key(p) else "not set")
        refresh()
        remember = tk.BooleanVar(value=False)
        ttk.Checkbutton(frm, text="Remember entered keys on this PC (plain text in "
                        "%APPDATA%\\LLMCouncil\\keys.json)",
                        variable=remember).grid(row=99, column=0, columnspan=4, sticky="w", pady=8)

        def save():
            for p, e in entries.items():
                v = e.get().strip()
                if v:
                    engine.set_key(p, v, remember.get())
            self.load_models_keep_checks()
            d.destroy()
        bf = ttk.Frame(frm)
        bf.grid(row=100, column=0, columnspan=4, sticky="e")
        ttk.Button(bf, text="Save", command=save).pack(side="right")
        ttk.Button(bf, text="Cancel", command=d.destroy).pack(side="right", padx=6)
        d.grab_set()

    def load_models_keep_checks(self):
        for i in self.tree.get_children():
            spec = self.tree.set(i, "model")
            p, _ = providers.parse_spec(spec)
            ok = bool(providers.get_key(p))
            self.tree.set(i, "status", "" if ok else "no key")
            self.tree.item(i, tags=("" if ok else "dim",))

    # ------------------------------------------------------------- actions
    def set_busy(self, busy: bool):
        self.btn_run.configure(state="disabled" if busy else "normal")
        self.btn_disc.configure(state="disabled" if busy else "normal")
        self.btn_cancel.configure(state="normal" if busy else "disabled")

    def emit(self, kind, **kw):
        self.q.put((kind, kw))

    def on_discover(self):
        self.set_busy(True)
        self.set_status("Discovering models\u2026")
        self.nb.select(self.log_frame)
        self.log(f"Discovery started (per provider: {self.per.get()}, "
                 f"verify: {self.verify.get()})")
        per, verify = max(1, int(self.per.get())), bool(self.verify.get())
        self.job = engine.Job(lambda: engine.discover(per, verify, self.llms_path, self.emit),
                              self.emit)
        self.job.start()

    def on_run(self):
        if self.job is not None and self.btn_run.instate(["disabled"]):
            return
        prompt = self.prompt.get("1.0", "end").strip()
        specs = [s for c, s in self.get_models() if c]
        if not prompt:
            messagebox.showinfo("Prompt", "Type a prompt first.", parent=self)
            return
        if not specs:
            messagebox.showinfo("Models", "Tick at least one model.", parent=self)
            return
        self.save_models()
        (self.dir / "prompt.txt").write_text(prompt, encoding="utf-8")
        self.outputs = {s: "Queued\u2026" for s in specs}
        self.running.clear()
        for s in specs:
            self.set_row_status(s, "queued")
        self.refresh_outputs()
        self.set_text(self.cons_text, "Waiting for the models\u2026")
        self.nb.select(self.cons_frame)
        self.set_busy(True)
        self.set_status(f"Running {len(specs)} models\u2026")
        args = dict(prompt=prompt, specs=specs, judge_choice=self.judge.get(),
                    out_dir=self.dir / "results", consensus_path=self.dir / "consensus.md",
                    timeout=float(self.timeout.get()), judge_timeout=float(self.jtimeout.get()),
                    concurrency=8)
        self.job = engine.Job(lambda: engine.run_council(emit=self.emit, **args), self.emit)
        self.job.start()

    def on_cancel(self):
        if self.job:
            self.job.cancel()

    def open_folder(self):
        try:
            if sys.platform.startswith("win"):
                os.startfile(self.dir)  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open", str(self.dir)])
        except Exception as e:
            messagebox.showerror("Open folder", str(e), parent=self)

    def copy_tab(self):
        t = self.text_of.get(self.nb.select())
        if t:
            self.clipboard_clear()
            self.clipboard_append(t.get("1.0", "end").strip())
            self.set_status("Copied current tab to clipboard.")

    # ------------------------------------------------------- event handling
    def selected_spec(self):
        sel = self.tree.selection()
        return self.tree.set(sel[0], "model") if sel else None

    def refresh_outputs(self):
        parts = [f"{'=' * 6} {s} {'=' * 6}\n{body}\n" for s, body in self.outputs.items()]
        self.set_text(self.all_text, "\n".join(parts) if parts else "Nothing yet.")
        sel = self.selected_spec()
        if sel in self.outputs and sel in self.iid:
            status = self.tree.set(self.iid[sel], "status")
            self.set_text(self.model_text, f"{sel}  [{status}]\n\n{self.outputs[sel]}")

    def on_tree_select(self, _event=None):
        spec = self.selected_spec()
        if not spec:
            return
        if spec in self.outputs:
            self.refresh_outputs()
            self.nb.select(self.model_frame)
        else:
            self.set_text(self.model_text, f"{spec}\n\nNo output yet. Tick it and press Run.")
            self.nb.select(self.model_frame)

    def put_output(self, spec: str, body: str):
        self.outputs[spec] = body
        self.refresh_outputs()

    def handle(self, kind: str, d: dict):
        if kind == "model_skip":
            self.set_row_status(d["spec"], d["msg"], "dim")
            self.put_output(d["spec"], f"Skipped: {d['msg']}")
            self.log(f"skip {d['spec']}: {d['msg']}")
        elif kind == "model_start":
            self.running[d["spec"]] = time.time()
            self.set_row_status(d["spec"], "running 0s", "run")
            self.put_output(d["spec"], "Waiting for response\u2026")
        elif kind == "model_done":
            self.running.pop(d["spec"], None)
            self.set_row_status(d["spec"], f"done {d['secs']:.0f}s", "ok")
            self.put_output(d["spec"], d["text"])
        elif kind == "model_fail":
            self.running.pop(d["spec"], None)
            self.set_row_status(d["spec"], "FAILED", "fail")
            self.put_output(d["spec"], f"FAILED after {d['secs']:.0f}s\n\n{d['msg']}")
            self.log(f"FAIL {d['spec']}: {d['msg'][:300]}")
        elif kind == "judge_start":
            self.set_status(f"Asking judge {d['judge']}\u2026")
            self.set_text(self.cons_text, f"All models finished. Asking judge {d['judge']} "
                          "for a consensus\u2026")
        elif kind == "judge_fail":
            self.log(f"judge {d['judge']} failed: {d['msg'][:300]}")
        elif kind == "consensus":
            self.set_text(self.cons_text, d["text"])
            self.set_status(f"Consensus by {d['judge']} \u2192 {self.dir / 'consensus.md'}")
            self.nb.select(self.cons_frame)
        elif kind == "consensus_fail":
            self.set_text(self.cons_text, d["msg"])
            self.set_status("No consensus produced.")
            self.log(d["msg"])
        elif kind == "disc_start":
            self.log(f"discovering {d['provider']}\u2026")
        elif kind == "disc_provider":
            r = d["result"]
            if r.get("picks"):
                self.log(f"{d['provider']}: picked {', '.join(r['picks'])}")
            else:
                self.log(f"{d['provider']}: {r.get('error', 'nothing found')}")
            for n in r.get("notes", []):
                self.log(f"   verify {n}")
        elif kind == "disc_done":
            if d["written"]:
                self.load_models()
                self.log(f"Wrote {self.llms_path} (previous copy saved as llms.txt.bak)")
                self.set_status("Discovery finished; llms.txt updated.")
            else:
                self.set_status("Discovery finished; nothing usable found (see Log).")
        elif kind == "log":
            self.log(d["msg"])
        elif kind == "finished":
            self.running.clear()
            self.set_busy(False)
            for s in list(self.outputs):
                row = self.iid.get(s)
                if row and self.tree.set(row, "status").startswith(("queued", "running")):
                    self.set_row_status(s, "cancelled")

    def poll(self):
        try:
            while True:
                kind, d = self.q.get_nowait()
                try:
                    self.handle(kind, d)
                except Exception as e:  # never let a UI bug kill the poll loop
                    self.log(f"UI error handling {kind}: {e!r}")
        except queue.Empty:
            pass
        self.after(100, self.poll)

    def tick(self):
        now = time.time()
        for spec, t0 in self.running.items():
            self.set_row_status(spec, f"running {now - t0:.0f}s", "run")
        self.after(1000, self.tick)


def main():
    try:
        import ctypes
        ctypes.windll.shcore.SetProcessDpiAwareness(1)  # crisp on high-DPI Windows
    except Exception:
        pass
    App().mainloop()


if __name__ == "__main__":
    main()
