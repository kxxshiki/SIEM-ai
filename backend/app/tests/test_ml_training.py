import numpy as np

from app.ml import predict, train


def test_training_uses_separate_splits_and_only_normal_if_training_rows(monkeypatch, tmp_path):
    monkeypatch.setattr(train, "MODEL_DIR", str(tmp_path))
    monkeypatch.setattr(train, "REAL_DATASET_PATH", "")
    monkeypatch.setattr(train, "ISOLATION_FOREST_CONTAMINATION", "auto")
    metrics = train.train_models()
    assert metrics["training_rows"] == 2400
    assert metrics["isolation_forest_training_rows"] == 480
    assert metrics["validation_rows"] == 800
    assert metrics["test_rows"] == 800
    assert metrics["threshold_tuning"] is False
    assert all((tmp_path / filename).is_file() for filename in (
        "isolation_forest.pkl", "random_forest.pkl", "metrics.pkl",
    ))


def test_prediction_returns_model_class_not_probability_column(monkeypatch):
    class Isolation:
        def predict(self, _matrix):
            return np.array([1])

    class Forest:
        classes_ = np.array([2, 4])

        def predict_proba(self, _matrix):
            return np.array([[0.1, 0.9]])

    monkeypatch.setattr(predict, "_ensure_loaded", lambda: None)
    monkeypatch.setattr(predict, "_iso_forest", Isolation())
    monkeypatch.setattr(predict, "_rf", Forest())
    _, classes, _ = predict.predict_batch(np.array([[1, 2, 3, 4, 5]], dtype=float))
    assert classes.tolist() == [4]
