from fastapi.testclient import TestClient

from app.core.config import settings


def test_metrics_endpoint_exposes_core_metrics(client: TestClient) -> None:
    # Trigger at least one API request sample before scraping metrics.
    config_response = client.get(f"{settings.API_V1_STR}/exchanges/config")
    assert config_response.status_code == 200

    response = client.get("/metrics")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")

    payload = response.text
    assert "cent_api_requests_total" in payload
    assert "cent_api_request_duration_seconds" in payload
    assert "cent_exchange_requests_total" in payload
    assert "cent_order_operations_total" in payload
    assert "cent_market_data_messages_total" in payload
    assert "cent_strategy_start_validation_total" in payload
    assert "cent_mm_run_status_total" in payload
    assert "cent_hedged_mm_ws_fills_total" in payload
    assert "cent_hedged_mm_fill_wait_seconds" in payload


def test_request_id_header_generated(client: TestClient) -> None:
    response = client.get(f"{settings.API_V1_STR}/utils/health-check/")
    assert response.status_code == 200
    assert response.headers.get("x-request-id")


def test_request_id_header_propagated(client: TestClient) -> None:
    request_id = "req-test-observability-123"
    response = client.get(
        f"{settings.API_V1_STR}/utils/health-check/",
        headers={"x-request-id": request_id},
    )
    assert response.status_code == 200
    assert response.headers.get("x-request-id") == request_id
