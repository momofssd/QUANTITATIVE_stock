"""HTTP + WebSocket layer: thin routes that validate input and call services."""
from fastapi import APIRouter

from .routes import bars, live, portfolio, quote, search, strategy, system

api_router = APIRouter()
for _module in (system, search, quote, bars, portfolio, strategy, live):
    api_router.include_router(_module.router)

__all__ = ["api_router"]
