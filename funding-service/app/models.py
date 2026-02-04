from sqlalchemy import Boolean, Column, DateTime, Float, ForeignKey, Integer, String
from sqlalchemy.orm import DeclarativeBase, relationship


class Base(DeclarativeBase):
    pass


class Exchange(Base):
    __tablename__ = "exchanges"

    id = Column(Integer, primary_key=True)
    slug = Column(String(50), unique=True, nullable=False)
    display_name = Column(String(100), nullable=False)
    funding_interval_h = Column(Integer, default=8)
    active = Column(Boolean, default=True)

    funding_rates = relationship("FundingRate", back_populates="exchange")


class Symbol(Base):
    __tablename__ = "symbols"

    id = Column(Integer, primary_key=True)
    name = Column(String(30), unique=True, nullable=False)
    base_asset = Column(String(10), nullable=False)
    canonical = Column(String(30), nullable=False)
    multiplier = Column(Float, default=1.0)

    funding_rates = relationship("FundingRate", back_populates="symbol")


class ExchangeSymbol(Base):
    __tablename__ = "exchange_symbols"

    exchange_id = Column(Integer, ForeignKey("exchanges.id"), primary_key=True)
    symbol_id = Column(Integer, ForeignKey("symbols.id"), primary_key=True)
    max_leverage = Column(Float)

    exchange = relationship("Exchange")
    symbol = relationship("Symbol")


class FundingRate(Base):
    __tablename__ = "funding_rates"

    timestamp = Column(DateTime(timezone=True), primary_key=True, nullable=False)
    exchange_id = Column(Integer, ForeignKey("exchanges.id"), primary_key=True, nullable=False)
    symbol_id = Column(Integer, ForeignKey("symbols.id"), primary_key=True, nullable=False)
    rate = Column(Float, nullable=False)

    exchange = relationship("Exchange", back_populates="funding_rates")
    symbol = relationship("Symbol", back_populates="funding_rates")


class LiveRate(Base):
    __tablename__ = "live_rates"

    exchange_id = Column(Integer, ForeignKey("exchanges.id"), primary_key=True)
    symbol_id = Column(Integer, ForeignKey("symbols.id"), primary_key=True)
    rate = Column(Float, nullable=False)
    updated_at = Column(DateTime(timezone=True), nullable=False)

    exchange = relationship("Exchange")
    symbol = relationship("Symbol")
