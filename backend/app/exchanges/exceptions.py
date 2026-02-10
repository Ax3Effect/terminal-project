class ExchangeError(Exception):
    pass


class MarketNotFoundError(ExchangeError):
    """Raised when a requested market/symbol is not supported by the exchange."""


class AuthenticationError(ExchangeError):
    pass


class RateLimitError(ExchangeError):
    pass


class NetworkError(ExchangeError):
    pass


class OrderRejected(ExchangeError):
    pass
