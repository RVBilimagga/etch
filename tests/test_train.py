import json

from etch_train.model import load
from etch_train.train import train


def test_tiny_training_run(tmp_path):
    (tmp_path / "config.json").write_text(json.dumps({"hidden": [8], "fan_in": [6, 6], "bits": [2]}))
    m = train(tmp_path, log=lambda s: None, epochs=2)
    on_disk = json.loads((tmp_path / "metrics.json").read_text())
    assert on_disk == m
    assert set(m) == {"accuracy", "macro_f1", "per_class_recall", "confusion", "float_baseline",
                      "n_test", "train_seconds"}
    assert set(m["float_baseline"]) == {"accuracy", "macro_f1"}
    assert len(m["per_class_recall"]) == 5 and len(m["confusion"]) == 5
    model, cfg = load(tmp_path / "model.pt")
    assert cfg["hidden"] == [8] and cfg["epochs"] == 2
