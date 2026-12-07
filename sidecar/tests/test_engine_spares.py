"""Spare converter processes (engine._Spare): started ahead, one job each.

Node and the engine are replaced by a small Python script that speaks the
same protocol as `convert.mjs --warm` - arguments as a JSON array on stdin,
relative to the spare's directory, artifacts into `out`. What is checked is
the sidecar's half: how a spare is locked in, how a job's files get in and
the results out, the time limit, and that a spare is never used twice.
"""

import json
import sys
import time

import pytest

from scoreview_sidecar import config, engine, errors

FAKE_CONVERTER = r'''
import json, pathlib, sys, time
args = json.loads(sys.stdin.read() or "null")
if args is None:
    sys.exit(0)
(pathlib.Path("seen.json")).write_text(json.dumps(args))
mode = pathlib.Path("input.mscz").read_text()
if mode == "sleep":
    time.sleep(30)
if mode == "fail":
    sys.stderr.write("Error: kaputt\n    at main (convert.mjs:1:1)\n")
    sys.exit(1)
if mode == "nopages":
    sys.exit(3)
out = pathlib.Path(args[-1])
for n in (1, 2):
    (out / f"page-{n}.svg").write_text("<svg/>")
for name in ("timing.json", "measures.json", "meta.json"):
    (out / name).write_text("{}")
if "--variant" in args:
    base = pathlib.Path(args[args.index("--base") + 1])
    (out / "base-seen.txt").write_text((base / "timing.json").read_text())
else:
    (out / "score.mid").write_text("MThd")
print(json.dumps({"pages": 2}))
'''


@pytest.fixture(autouse=True)
def fake_node(monkeypatch, tmp_path):
    script = tmp_path / "fake_converter.py"
    script.write_text(FAKE_CONVERTER, encoding="utf-8")
    calls = []
    real_command = engine._command

    def command(read, write, args, time_limit=True):
        calls.append({"real": real_command(read, write, args, time_limit), "read": read, "write": write})
        return [sys.executable, str(script)]

    monkeypatch.setattr(engine, "_command", command)
    monkeypatch.setattr(config, "ENGINE_SPARES", 1)
    monkeypatch.setattr(config, "TIMEOUT_SECONDS_NUMERIC", 20.0)
    yield calls
    # No process and no directory may outlive a test.
    engine._SPARES_STARTED = False
    with engine._SPARES_LOCK:
        for spare in engine._SPARES:
            spare.discard()
        engine._SPARES.clear()


def _score(tmp_path, content="ok"):
    path = tmp_path / "job" / "input.mscz"
    path.parent.mkdir(exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _take():
    engine._refill()
    with engine._SPARES_LOCK:
        return engine._SPARES.pop(0)


def test_ein_spare_ist_auf_sein_verzeichnis_beschraenkt(fake_node):
    spare = _take()
    try:
        call = fake_node[-1]
        assert call["read"] == [spare.dir]
        assert call["write"] == [spare.dir / "out"]
        real = call["real"]
        # It waits for its job an unknown time - no `timeout` around it.
        assert real[0] == config.NODE_BIN
        assert real[1:3] == ["--liftoff-only", "--permission"]
        assert real[-2:] == [str(config.CONVERTER_DIR / "convert.mjs"), "--warm"]
        assert spare.dir.parent == config.JOBS_DIR
    finally:
        spare.discard()


def test_ohne_start_konvertiert_alles_kalt(monkeypatch, tmp_path):
    kalt = []
    monkeypatch.setattr(engine, "_run", lambda *a: kalt.append(a) or "")
    with pytest.raises(errors.ConversionError):  # the cold stub writes no page
        engine.convert(_score(tmp_path), tmp_path / "out")
    assert len(kalt) == 1
    assert engine._SPARES == []


def test_konvertierung_ueber_einen_spare(monkeypatch, tmp_path):
    monkeypatch.setattr(engine, "_run", lambda *a: pytest.fail("cold start despite a spare"))
    engine.start_spares()
    spare = engine._SPARES[0]

    pages = engine.convert(_score(tmp_path), tmp_path / "out")

    assert [p.name for p in pages] == ["page-1.svg", "page-2.svg"]
    assert (tmp_path / "out" / "score.mid").read_text() == "MThd"
    # Used once, then gone with its directory.
    assert not spare.dir.exists()
    assert not spare.alive()
    assert spare not in engine._SPARES


def test_variante_ueber_einen_spare_mit_der_basis(tmp_path):
    engine.start_spares()
    base = tmp_path / "base"
    base.mkdir()
    (base / "timing.json").write_text('{"basis": true}', encoding="utf-8")
    (base / "measures.json").write_text("{}", encoding="utf-8")

    pages = engine.convert_variant(_score(tmp_path), "ex1~orig~w~0", base, tmp_path / "out")

    assert len(pages) == 2
    assert not (tmp_path / "out" / "score.mid").exists()
    assert (tmp_path / "out" / "base-seen.txt").read_text() == '{"basis": true}'


def test_die_argumente_sind_relativ_zum_spare(tmp_path):
    spare = _take()
    seen = spare.dir / "seen.json"
    collected = {}
    real_discard = spare.discard

    def discard():
        collected["args"] = json.loads(seen.read_text())
        real_discard()

    spare.discard = discard
    spare.run({"input.mscz": _score(tmp_path)}, ["input.mscz", "out"], tmp_path)
    # Nothing of the job directory reaches the process, only names below its own.
    assert collected["args"] == ["input.mscz", "out"]


def test_zeitlimit_gilt_ab_dem_auftrag(monkeypatch, tmp_path):
    spare = _take()
    # Waiting longer than the limit is no problem - the limit starts with the job.
    time.sleep(0.3)
    monkeypatch.setattr(config, "TIMEOUT_SECONDS_NUMERIC", 0.5)
    with pytest.raises(errors.ConversionError) as fehler:
        spare.run({"input.mscz": _score(tmp_path, "sleep")}, ["input.mscz", "out"], tmp_path / "out")
    assert fehler.value.code == errors.TIMEOUT
    assert not spare.alive()
    assert not spare.dir.exists()


def test_fehler_und_exitcode_wie_beim_kalten_lauf(tmp_path):
    spare = _take()
    with pytest.raises(errors.ConversionError, match="engine conversion failed: Error: kaputt") as fehler:
        spare.run({"input.mscz": _score(tmp_path, "fail")}, ["input.mscz", "out"], tmp_path)
    assert fehler.value.code == errors.CONVERSION_FAILED

    spare = _take()
    with pytest.raises(errors.ConversionError) as fehler:
        spare.run({"input.mscz": _score(tmp_path, "nopages")}, ["input.mscz", "out"], tmp_path)
    assert fehler.value.code == errors.CONVERTER_EXIT_CODES.get(3, errors.CONVERSION_FAILED)


def test_ein_beendeter_spare_wird_uebergangen(monkeypatch, tmp_path):
    engine.start_spares()
    toter = engine._SPARES[0]
    toter._process.stdin.close()  # empty stdin: the converter ends quietly
    toter._process.wait()
    kalt = []
    monkeypatch.setattr(engine, "_run", lambda *a: kalt.append(a) or "")
    monkeypatch.setattr(engine, "_pages", lambda out_dir: [])

    engine.convert(_score(tmp_path), tmp_path / "out")

    assert len(kalt) == 1
    assert not toter.dir.exists()


def test_nach_der_entnahme_wird_nachgefuellt(tmp_path):
    engine.start_spares()
    erster = engine._SPARES[0]
    engine.convert(_score(tmp_path), tmp_path / "out")
    for _ in range(100):
        if engine._SPARES:
            break
        time.sleep(0.05)
    assert len(engine._SPARES) == 1
    assert engine._SPARES[0] is not erster


def test_ohne_zahl_als_zeitlimit_keine_spares(monkeypatch):
    # `timeout` understands values _timeout_as_seconds does not; then the
    # limit could not be enforced on a spare, and every run starts cold.
    monkeypatch.setattr(config, "TIMEOUT_SECONDS_NUMERIC", None)
    engine.start_spares()
    assert engine._SPARES == []


def test_null_spares_abschaltbar(monkeypatch):
    monkeypatch.setattr(config, "ENGINE_SPARES", 0)
    engine.start_spares()
    assert engine._SPARES == []
