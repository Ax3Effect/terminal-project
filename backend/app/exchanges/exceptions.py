class ExchangeError(Exception):
    pass


class AuthenticationError(ExchangeError):
    pass


class RateLimitError(ExchangeError):
    pass


class NetworkError(ExchangeError):
    pass


class OrderRejected(ExchangeError):
    pass
