#!/usr/bin/env python3
"""Build the README diagrams as .excalidraw files (light + dark).

Usage: python3 gen.py OUTDIR
Writes functional (the path of a seat request) and architecture (what the
plugin is made of), each as NAME.excalidraw and NAME-dark.excalidraw.
Layout as code: fixed coordinates, fixed seeds, so a second run gives the
same files.
"""

import json
import random
import sys

LIGHT = {"bg": "#ffffff", "ink": "#1e1e1e", "muted": "#6b737c", "stop": "#c92a2a"}
DARK = {"bg": "#0d1117", "ink": "#d0d7de", "muted": "#8b949e", "stop": "#ff8787"}
# light fill -> dark fill (same hue, low luminance)
FILLS = {
    "blue": ("#a5d8ff", "#1b3a57"),
    "green": ("#b2f2bb", "#1d4428"),
    "teal": ("#c3fae8", "#143f37"),
    "red": ("#ffc9c9", "#562525"),
    "violet": ("#d0bfff", "#35275c"),
    "yellow": ("#ffec99", "#4a3f12"),
    "gray": ("#e9ecef", "#262c33"),
    "none": ("transparent", "transparent"),
}
EXCALIFONT = 5
CHAR_W = 0.5  # average glyph width / font size, enough to size free text


class Scene:
    def __init__(self, dark):
        self.dark = dark
        self.pal = DARK if dark else LIGHT
        self.els = []
        self.n = 0
        self.rnd = random.Random(42)

    def _base(self, kind, x, y, w, h, **kw):
        self.n += 1
        el = {
            "id": f"{kind[:2]}{self.n}",
            "type": kind,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": self.pal["ink"],
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": None,
            "roundness": None,
            "seed": self.rnd.randint(1, 2**31 - 1),
            "version": 1,
            "versionNonce": self.rnd.randint(1, 2**31 - 1),
            "isDeleted": False,
            "boundElements": [],
            "updated": 1,
            "link": None,
            "locked": False,
        }
        el.update(kw)
        self.els.append(el)
        return el

    def text(self, x, y, s, size=20, align="left", w=None, color=None, container=None, valign="top"):
        lines = s.split("\n")
        h = len(lines) * size * 1.25
        if w is None:
            w = max(len(line) for line in lines) * size * CHAR_W
        return self._base(
            "text",
            x,
            y,
            w,
            h,
            text=s,
            originalText=s,
            fontSize=size,
            fontFamily=EXCALIFONT,
            textAlign=align,
            verticalAlign=valign,
            containerId=container,
            lineHeight=1.25,
            autoResize=True,
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
        )

    def note(self, x, y, s, size=18, color="muted"):
        return self.text(x, y, s, size=size, color=color)

    def box(self, x, y, w, h, label="", fill="gray", size=20, dashed=False, ellipse=False, stroke=None, width=2):
        el = self._base(
            "ellipse" if ellipse else "rectangle",
            x,
            y,
            w,
            h,
            backgroundColor=FILLS[fill][1 if self.dark else 0],
            strokeStyle="dashed" if dashed else "solid",
            strokeWidth=width,
            strokeColor=self.pal.get(stroke, stroke) or self.pal["ink"],
            roundness=None if ellipse else {"type": 3},
        )
        if label:
            th = (label.count("\n") + 1) * size * 1.25
            t = self.text(
                x + 6, y + (h - th) / 2, label, size=size, align="center", w=w - 12, container=el["id"], valign="middle"
            )
            el["boundElements"].append({"type": "text", "id": t["id"]})
        return el

    def frame(self, x, y, w, h, title, size=22, stroke="muted", width=2):
        el = self.box(x, y, w, h, fill="none", stroke=stroke, width=width)
        self.text(x + 14, y + 10, title, size=size, color=stroke)
        return el

    def arrow(self, pts, both=False, dashed=False, start=None, end=None, color=None):
        x0, y0 = pts[0]
        rel = [[px - x0, py - y0] for px, py in pts]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        el = self._base(
            "arrow",
            x0,
            y0,
            max(xs) - min(xs),
            max(ys) - min(ys),
            points=rel,
            lastCommittedPoint=None,
            startArrowhead="arrow" if both else None,
            endArrowhead="arrow",
            elbowed=False,
            strokeStyle="dashed" if dashed else "solid",
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
            roundness={"type": 2} if len(pts) == 2 else None,
            startBinding=None,
            endBinding=None,
        )
        for key, tgt in (("startBinding", start), ("endBinding", end)):
            if tgt is not None:
                el[key] = {"elementId": tgt["id"], "focus": 0, "gap": 4}
                tgt["boundElements"].append({"type": "arrow", "id": el["id"]})
        return el

    def doc(self):
        return {
            "type": "excalidraw",
            "version": 2,
            "source": "docs/diagrams/gen.py",
            "elements": self.els,
            "appState": {"viewBackgroundColor": self.pal["bg"], "gridSize": None},
            "files": {},
        }


def functional(dark):
    """The path of one seat request, from the REST API to the Google Group."""
    s = Scene(dark)
    s.text(40, 20, "Looker Core admin: how a seat request reaches Looker", size=30)
    s.note(40, 64, "solid: in this repository · dashed: outside it · pre-alpha: REST API only, no page yet")
    left, mid, right = 40, 390, 770
    side, w = 260, 290

    user = s.box(mid, 110, w, 90, "User\nsigned in to Backstage", fill="blue", ellipse=True, dashed=True)
    api = s.box(mid, 260, w, 90, "REST API\nsign-in, permission,\npayload", fill="blue", size=18)
    checks = s.box(mid, 410, w, 110, "Account and group checks\nallowed domain, active account,\nmanaged group, no duplicate", fill="yellow", size=18)
    refused = s.box(right, 260, side, 260, "Refused\nwith an error code,\nno request created", fill="red", stroke="stop", width=4)
    policy = s.box(mid, 580, w, 90, "Approval policy\nof the group and its tier", fill="yellow")
    approver = s.box(left, 580, side, 110, "Approver\ndefault or group manager,\nnever the requester\nnor the target", fill="blue", size=18)
    rejected = s.box(left, 410, side, 90, "Rejected\nwith a reason", fill="red", stroke="stop", width=4)
    seat = s.box(mid, 750, w, 90, "Seat caps\nof the group and its tier", fill="yellow")
    wait = s.box(right, 750, side, 90, "Waitlist\nfirst in, first out", fill="violet")
    write = s.box(mid, 920, w, 110, "Write boundary\naccount checked again,\noutcome audited", fill="green")
    shadow = s.box(left, 920, side, 110, "Shadow mode (default)\nno write, skip audited,\nrequest stays approved", fill="gray", size=18)
    group = s.box(mid, 1110, w, 90, "Managed Google Group\nmember added", fill="teal", dashed=True)
    looker = s.box(right, 1110, side, 90, "Looker\naccess by the group", fill="teal", dashed=True)

    m = mid + w / 2
    s.arrow([(m, 200), (m, 260)], start=user, end=api)
    s.arrow([(m, 350), (m, 410)], start=api, end=checks)
    s.arrow([(m, 520), (m, 580)], start=checks, end=policy)
    s.arrow([(m, 670), (m, 750)], start=policy, end=seat)
    s.text(m + 14, 698, "pre-approved", size=18)
    s.arrow([(m, 840), (m, 920)], start=seat, end=write)
    s.text(m + 14, 868, "free", size=18)
    s.arrow([(m, 1030), (m, 1110)], start=write, end=group)
    s.text(m + 14, 1058, "shadow mode off", size=18)

    for y, src in ((305, api), (465, checks)):
        s.arrow([(mid + w, y), (right, y)], start=src, end=refused, color="stop")
        s.text(mid + w + 22, y - 32, "fails", size=18, color="stop")
    s.arrow([(mid + w, 625), (right + side / 2, 625), (right + side / 2, 520)], start=policy, end=refused, color="stop")
    s.text(mid + w + 22, 593, "no approver", size=18, color="stop")

    s.arrow([(mid, 625), (left + side, 625)], start=policy, end=approver)
    s.text(left + side + 10, 572, "approval\nneeded", size=18)
    s.arrow([(left + side / 2, 580), (left + side / 2, 500)], start=approver, end=rejected, color="stop")
    s.text(left + side / 2 + 14, 528, "no", size=18, color="stop")
    s.arrow([(left + side / 2, 690), (left + side / 2, 795), (mid, 795)], start=approver, end=seat)
    s.text(left + side / 2 + 14, 728, "yes", size=18)

    s.arrow([(mid + w, 795), (right, 795)], start=seat, end=wait)
    s.text(mid + w + 26, 763, "full", size=18)
    s.arrow([(right + side / 2, 840), (right + side / 2, 975), (mid + w, 975)], start=wait, end=write)
    s.text(right + side / 2 - 116, 868, "seat freed", size=18)

    s.arrow([(mid, 975), (left + side, 975)], start=write, end=shadow)
    s.text(left + side + 30, 943, "on", size=18)
    s.arrow([(mid + w, 1155), (right, 1155)], dashed=True, start=group, end=looker)
    s.text(mid + w + 8, 1123, "IAM role", size=18)
    return s.doc()


def architecture(dark):
    """The packages, what they talk to, the adopter kit and the CI."""
    s = Scene(dark)
    s.text(40, 20, "Looker Core admin: what it is made of", size=30)
    s.note(40, 64, "solid: in this repository · dashed: outside it · pre-alpha: only the backend does something yet")
    ext, ew = 800, 260

    app = s.box(40, 110, 690, 80, "Backstage app of the adopter\nsign-in, permissions, catalog, Scaffolder", fill="violet", dashed=True)
    cloud = s.box(ext, 110, ew, 80, "Cloud Identity\nmanaged Google Groups", fill="teal", dashed=True)

    pkgs = s.frame(40, 260, 690, 670, "plugins/", width=3)
    s.box(60, 320, 270, 140, "scaffolder-backend-\nmodule-looker-core-admin\nregistered,\nno action yet", fill="gray", size=18)
    front = s.box(60, 490, 270, 140, "looker-core-admin\n(frontend)\nregistered,\nno page yet", fill="gray", size=18)
    back = s.frame(360, 310, 350, 430, "looker-core-admin-backend", size=20)
    svc = s.box(380, 355, 310, 110, "src/service/\nREST API, access service,\nmembership writer", fill="blue", size=18)
    db = s.box(380, 485, 310, 110, "src/database/\nmigrations, store,\naudit log", fill="blue", size=18)
    s.box(380, 615, 310, 110, "src/looker/\nread-only API client, simulator\nnot connected yet", fill="gray", size=18)
    common = s.box(60, 810, 650, 100, "looker-core-admin-common\nconfiguration, API contracts, permissions,\npure engines (policy, seats, waitlist, cost…)", fill="yellow", size=18)

    core = s.box(ext, 335, ew, 145, "gcp-core\n(sibling repository)\nidentity, directory,\ngroups client,\nshadow writes", fill="green", size=18, dashed=True)
    pg = s.box(ext, 500, ew, 80, "PostgreSQL\nthe plugin's database", fill="teal", dashed=True)

    ci = s.box(40, 1010, 320, 140, ".github/workflows/\nci.yml: docs checks, types,\nlint, tests, build\nharness.yml: calls Belayline", fill="gray", size=18)
    kit = s.box(410, 1010, 320, 140, "templates/\nconfiguration, wiring,\nTerraform IAM, CI jobs,\nScaffolder templates", fill="yellow", size=18)
    own = s.box(ext, 1010, ew, 140, "Adopter's repositories\nadapted copies", fill="violet", dashed=True)

    s.arrow([(385, 190), (385, 260)], start=app, end=pkgs)
    s.text(400, 212, "loads the packages", size=18)
    s.arrow([(690, 410), (ext, 410)], start=svc, end=core)
    s.arrow([(690, 540), (ext, 540)], start=db, end=pg)
    s.arrow([(ext + ew / 2, 335), (ext + ew / 2, 190)], start=core, end=cloud)
    s.text(ext + ew / 2 + 14, 214, "adds, removes\nmembers;\nsimulated\nby default", size=18)
    s.arrow([(195, 630), (195, 810)], start=front, end=common)
    s.text(210, 700, "imports", size=18)
    s.arrow([(535, 740), (535, 810)], start=back, end=common)
    s.text(550, 762, "imports", size=18)
    s.arrow([(200, 1010), (200, 930)], start=ci, end=pkgs)
    s.text(215, 958, "checks", size=18)
    s.arrow([(730, 1080), (ext, 1080)], start=kit, end=own)
    return s.doc()


def main():
    out = sys.argv[1]
    for name, fn in (("functional", functional), ("architecture", architecture)):
        for dark, suffix in ((False, ""), (True, "-dark")):
            with open(f"{out}/{name}{suffix}.excalidraw", "w") as f:
                json.dump(fn(dark), f, indent=1)
                f.write("\n")


if __name__ == "__main__":
    main()
